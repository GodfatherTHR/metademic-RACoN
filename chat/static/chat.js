/* RACoN web chat client. No framework, no CDN: the site CSP allows only same-origin
   scripts and styles, so everything here is plain DOM work. */

(function () {
  "use strict";

  var STARTERS = [
    "Explain what RACoN does in two sentences",
    "Write a Python function that reverses a linked list",
    "Compare local and distributed inference for me",
    "Draft a short release note for a new version"
  ];

  var state = {
    user: null,
    allowance: null,
    network: null,
    conversations: [],
    activeId: null,
    sending: false,
    abortController: null,
    webMode: "off",
    ragMode: "off",
    ragEnabled: true,
    uploadingPdf: false,
    voiceEnabled: true,
    voiceBrowserFallback: true,
    voiceAutoSpeak: false,
    recording: false,
    mediaRecorder: null,
    recordedChunks: [],
    voiceStream: null,
    recordingTimer: null,
    recordingTick: null,
    recordingStartedAt: 0,
    cancelRecording: false,
    startingRecording: false,
    transcribing: false,
    voiceStage: "idle",
    voiceStageTimer: null,
    speakingAudio: null,
    speakingUrl: "",
    speakingText: "",
    speakingStatus: "idle",
    speakingToken: 0,
    speakingAbort: null,
    ttsCache: new Map(),
    ttsPending: new Map(),
    authMode: "login",
    googleAuthEnabled: false,
    sharedToken: "",
    sharedView: false,
    sharedOwner: "",
    sharedData: null,
    shareConversationId: "",
    shareData: null
  };

  var el = {
    app: document.getElementById("app"),
    scrim: document.getElementById("scrim"),
    sidebar: document.getElementById("sidebar"),
    sidebarOpen: document.getElementById("sidebar-open"),
    sidebarClose: document.getElementById("sidebar-close"),
    newChat: document.getElementById("new-chat"),
    convList: document.getElementById("conv-list"),
    netCard: document.getElementById("net-card"),
    account: document.getElementById("account"),
    convTitle: document.getElementById("conv-title"),
    status: document.getElementById("status"),
    messages: document.getElementById("messages"),
    inner: document.getElementById("messages-inner"),
    scrollBottom: document.getElementById("scroll-bottom"),
    allowance: document.getElementById("allowance"),
    voiceStage: document.getElementById("voice-stage"),
    voiceStageTitle: document.getElementById("voice-stage-title"),
    voiceStageDetail: document.getElementById("voice-stage-detail"),
    voiceTimer: document.getElementById("voice-timer"),
    voiceStopBtn: document.getElementById("voice-stop-btn"),
    voiceCancelBtn: document.getElementById("voice-cancel-btn"),
    input: document.getElementById("input"),
    send: document.getElementById("send"),
    stop: document.getElementById("stop"),
    webToggle: document.getElementById("web-toggle"),
    webToggleLabel: document.getElementById("web-toggle-label"),
    ragToggle: document.getElementById("rag-toggle"),
    ragToggleLabel: document.getElementById("rag-toggle-label"),
    pdfUploadBtn: document.getElementById("pdf-upload-btn"),
    pdfUploadLabel: document.getElementById("pdf-upload-label"),
    pdfUploadInput: document.getElementById("pdf-upload-input"),
    voiceInputBtn: document.getElementById("voice-input-btn"),
    voiceOutputToggle: document.getElementById("voice-output-toggle"),
    voiceOutputLabel: document.getElementById("voice-output-label"),
    memoryOpen: document.getElementById("memory-open"),
    memoryModal: document.getElementById("memory-modal"),
    memoryClose: document.getElementById("memory-close"),
    memoryForm: document.getElementById("memory-form"),
    memoryInput: document.getElementById("memory-input"),
    memoryAdd: document.getElementById("memory-add"),
    memoryList: document.getElementById("memory-list"),
    memoryError: document.getElementById("memory-error"),
    memoryAuthNote: document.getElementById("memory-auth-note"),
    memorySignin: document.getElementById("memory-signin"),
    modal: document.getElementById("auth-modal"),
    authClose: document.getElementById("auth-close"),
    authForm: document.getElementById("auth-form"),
    authLead: document.getElementById("auth-lead"),
    authError: document.getElementById("auth-error"),
    authSubmit: document.getElementById("auth-submit"),
    authName: document.getElementById("auth-name"),
    authEmail: document.getElementById("auth-email"),
    authPassword: document.getElementById("auth-password"),
    nameField: document.getElementById("name-field"),
    tabLogin: document.getElementById("tab-login"),
    tabSignup: document.getElementById("tab-signup"),
    googleAuth: document.getElementById("google-auth"),
    authDivider: document.getElementById("auth-divider"),
    shareChat: document.getElementById("share-chat"),
    sharedBanner: document.getElementById("shared-banner"),
    sharedBannerTitle: document.getElementById("shared-banner-title"),
    sharedBannerDetail: document.getElementById("shared-banner-detail"),
    sharedCopyBtn: document.getElementById("shared-copy-btn"),
    shareModal: document.getElementById("share-modal"),
    shareClose: document.getElementById("share-close"),
    shareCurrent: document.getElementById("share-current"),
    shareUrl: document.getElementById("share-url"),
    shareCopy: document.getElementById("share-copy"),
    shareMeta: document.getElementById("share-meta"),
    shareForm: document.getElementById("share-form"),
    shareEmail: document.getElementById("share-email"),
    shareError: document.getElementById("share-error"),
    shareSubmit: document.getElementById("share-submit"),
    shareRegenerate: document.getElementById("share-regenerate"),
    shareRevoke: document.getElementById("share-revoke"),
    toast: document.getElementById("toast")
  };

  /* ------------------------------------------------------------- utilities */

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (char) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char];
    });
  }

  function make(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function typingIndicator(label) {
    var wrap = make("div", "typing");
    wrap.setAttribute("role", "status");
    var text = make("span", "typing__label", label || "");
    var dots = make("span", "typing__dots");
    dots.setAttribute("aria-hidden", "true");
    dots.innerHTML = "<i></i><i></i><i></i>";
    wrap.appendChild(text);
    wrap.appendChild(dots);
    return wrap;
  }

  function initials(value) {
    var text = String(value || "").trim();
    if (!text) return "?";
    var parts = text.split(/[\s@._-]+/).filter(Boolean);
    if (parts.length === 1) return parts[0].slice(0, 2);
    return (parts[0][0] + parts[1][0]).slice(0, 2);
  }

  var toastTimer = null;
  function toast(message) {
    el.toast.textContent = message;
    el.toast.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      el.toast.hidden = true;
    }, 3600);
  }

  async function api(path, options) {
    var response = await fetch(path, Object.assign({
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" }
    }, options || {}));
    var data = null;
    try {
      data = await response.json();
    } catch (err) {
      data = null;
    }
    if (!response.ok) {
      var error = new Error(
        (data && data.error && data.error.message) || "Something went wrong."
      );
      error.code = data && data.error && data.error.code;
      error.status = response.status;
      throw error;
    }
    return data;
  }

  /* -------------------------------------------------------------- markdown */

  function inlineMarkdown(text) {
    var out = escapeHtml(text);
    out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/__([^_]+)__/g, "<strong>$1</strong>");
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (match, label, url) {
      if (!/^https?:\/\//i.test(url)) return label;
      return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + "</a>";
    });
    return out;
  }

  function isTableDivider(line) {
    return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
  }

  function splitRow(line) {
    return line
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map(function (cell) {
        return cell.trim();
      });
  }

  function stripThinking(text) {
    return String(text == null ? "" : text)
      .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "")
      .replace(/<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi, "")
      .replace(/<think\b[^>]*>[\s\S]*$/i, "");
  }

  var CODE_LANGUAGE_ALIASES = {
    py: "python",
    js: "javascript",
    ts: "typescript",
    jsx: "javascript",
    tsx: "typescript",
    sh: "bash",
    shell: "bash",
    zsh: "bash",
    "c++": "cpp",
    cc: "cpp",
    h: "c",
    hpp: "cpp",
    cs: "csharp",
    csharp: "csharp",
    rb: "ruby",
    rs: "rust",
    kt: "kotlin",
    pwsh: "powershell",
    ps1: "powershell",
    yml: "yaml",
    html: "html",
    htm: "html",
    xml: "xml"
  };

  var CODE_HASH_COMMENT = {
    python: 1, bash: 1, ruby: 1, yaml: 1, toml: 1, perl: 1, r: 1, powershell: 1
  };
  var CODE_SLASH_COMMENT = {
    javascript: 1, typescript: 1, java: 1, c: 1, cpp: 1, csharp: 1, go: 1,
    rust: 1, php: 1, swift: 1, kotlin: 1, json: 1, css: 1, scss: 1, dart: 1
  };
  var CODE_KEYWORDS = {
    python: "and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case",
    javascript: "async await break case catch class const continue debugger default delete do else export extends false finally for from function get if import in instanceof let new null of return set static super switch this throw true try typeof undefined var void while with yield",
    typescript: "abstract any as asserts async await boolean break case catch class const constructor continue debugger declare default delete do else enum export extends false finally for from function get if implements import in infer instanceof interface is keyof let module namespace never new null number object of private protected public readonly return set static string super switch symbol this throw true try type typeof undefined unique unknown var void while with yield",
    java: "abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while true false null",
    c: "auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while",
    cpp: "alignas auto bool break case catch char class const constexpr continue default delete do double else enum explicit export extern false float for friend goto if inline int long mutable namespace new noexcept nullptr operator private protected public register return short signed sizeof static struct switch template this throw true try typedef typename union unsigned using virtual void volatile while",
    csharp: "abstract as base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly ref return sbyte sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using virtual void volatile while async await var",
    go: "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var true false nil",
    rust: "as break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while async await dyn",
    bash: "if then else elif fi for while until do done case esac function in select time coproc true false",
    sql: "select from where insert into update delete create table alter drop join left right inner outer full on group by order having limit offset as and or not null distinct union all values set primary key foreign references index view trigger begin commit rollback case when then else end like between exists in is",
    ruby: "alias and begin break case class def defined do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield",
    json: "true false null"
  };
  var CODE_BUILTINS = {
    python: "print len range dict list set tuple str int float bool open input enumerate zip map filter sum min max abs any all sorted reversed type isinstance super self cls Exception ValueError TypeError",
    javascript: "console document window Math JSON Array Object String Number Boolean Promise Set Map RegExp Date Error parseInt parseFloat require module exports process",
    typescript: "console document window Math JSON Array Object String Number Boolean Promise Set Map RegExp Date Error parseInt parseFloat require module exports process",
    java: "System String Integer Double Boolean Math List ArrayList Map HashMap Set HashSet Object Exception",
    c: "printf scanf malloc free sizeof NULL",
    cpp: "std cout cin endl vector string map set shared_ptr unique_ptr nullptr",
    csharp: "Console String Int32 Double Boolean Math List Dictionary HashSet Task",
    go: "fmt Println Printf len cap make new append copy delete panic recover",
    rust: "println print vec format String Vec Option Some None Result Ok Err",
    bash: "echo export local readonly source cd pwd read exit",
    sql: "count sum avg min max coalesce now lower upper length substring",
    ruby: "puts print p require attr_accessor initialize",
    json: ""
  };

  function codeLanguage(raw) {
    var value = String(raw || "").trim().toLowerCase();
    if (!value) return "code";
    return CODE_LANGUAGE_ALIASES[value] || value;
  }

  function codeWordSet(language) {
    var keywords = CODE_KEYWORDS[language] || CODE_KEYWORDS.javascript || "";
    var builtins = CODE_BUILTINS[language] || "";
    var set = {};
    keywords.split(/\s+/).forEach(function (word) { if (word) set[word] = 1; });
    var builtinSet = {};
    builtins.split(/\s+/).forEach(function (word) { if (word) builtinSet[word] = 1; });
    return { keywords: set, builtins: builtinSet };
  }

  function highlightCode(code, rawLanguage) {
    var language = codeLanguage(rawLanguage);
    var words = codeWordSet(language);
    var hashComments = !!CODE_HASH_COMMENT[language];
    var slashComments = !!CODE_SLASH_COMMENT[language];
    var sqlComments = language === "sql";
    var markup = language === "html" || language === "xml";

    var patterns = [];
    if (slashComments) {
      patterns.push("\\/\\*[\\s\\S]*?\\*\\/");
      patterns.push("\\/\\/[^\\n]*");
    }
    if (hashComments) patterns.push("#[^\\n]*");
    if (sqlComments) patterns.push("--[^\\n]*");
    if (markup) patterns.push("<!--[\\s\\S]*?-->");
    patterns.push('"""[\\s\\S]*?"""');
    patterns.push("'''[\\s\\S]*?'''");
    patterns.push('"(?:\\\\.|[^"\\\\\\n])*"');
    patterns.push("'(?:\\\\.|[^'\\\\\\n])*'");
    patterns.push("`(?:\\\\.|[^`\\\\])*`");
    patterns.push("\\b\\d+(?:\\.\\d+)?\\b");
    patterns.push("[A-Za-z_$][A-Za-z0-9_$]*");

    var regex = new RegExp(patterns.join("|"), "g");
    var out = [];
    var last = 0;
    var match;

    function classify(token, rest) {
      if (
        token.indexOf("//") === 0 ||
        token.indexOf("/*") === 0 ||
        token.indexOf("#") === 0 ||
        token.indexOf("--") === 0 ||
        token.indexOf("<!--") === 0
      ) {
        return "tok-comment";
      }
      if (/^["'`]/.test(token)) return "tok-string";
      if (/^\d/.test(token)) return "tok-number";
      if (token === "true" || token === "false" || token === "null" ||
          token === "None" || token === "True" || token === "False" ||
          token === "undefined" || token === "nil") {
        return "tok-literal";
      }
      if (words.keywords[token]) return "tok-keyword";
      if (words.builtins[token]) return "tok-builtin";
      if (/^[A-Z][A-Za-z0-9_]*$/.test(token) && token.length > 1) return "tok-type";
      if (/^\s*\(/.test(rest)) return "tok-function";
      return "";
    }

    while ((match = regex.exec(code))) {
      if (match.index > last) out.push(escapeHtml(code.slice(last, match.index)));
      var token = match[0];
      var rest = code.slice(regex.lastIndex, regex.lastIndex + 24);
      var cls = classify(token, rest);
      out.push(
        cls
          ? '<span class="' + cls + '">' + escapeHtml(token) + "</span>"
          : escapeHtml(token)
      );
      last = regex.lastIndex;
    }
    if (last < code.length) out.push(escapeHtml(code.slice(last)));
    return out.join("");
  }

  function codeBlockHtml(code, rawLanguage) {
    var language = codeLanguage(rawLanguage);
    var lines = code.split("\n");
    var numbers = [];
    for (var index = 1; index <= Math.max(1, lines.length); index += 1) {
      numbers.push(String(index));
    }
    var langClass = /^[\w+-]+$/.test(language) ? ' class="language-' + escapeHtml(language) + '"' : "";
    return (
      '<div class="code-block">' +
      '<div class="code-head">' +
      '<span class="code-lang">' + escapeHtml(language) + "</span>" +
      '<button class="code-copy" type="button">Copy</button>' +
      "</div>" +
      '<div class="code-body">' +
      '<pre class="code-lines" aria-hidden="true">' + escapeHtml(numbers.join("\n")) + "</pre>" +
      '<pre class="code-code"><code' + langClass + ">" +
      highlightCode(code, language) +
      "</code></pre>" +
      "</div>" +
      "</div>"
    );
  }

  function preparePartialMath(expression) {
    var text = String(expression || "").trim();
    if (!text) return "";
    // Drop an unfinished trailing command or escape so KaTeX does not flash errors.
    text = text.replace(/(^|[^\\])\\[A-Za-z]*$/, "$1");
    text = text.replace(/[\^_&]$/, "");
    // Auto-close pending braces and \left ... environments while streaming.
    var depth = 0;
    for (var index = 0; index < text.length; index += 1) {
      var char = text[index];
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === "{") depth += 1;
      else if (char === "}" && depth > 0) depth -= 1;
    }
    for (var missing = 0; missing < depth; missing += 1) text += "}";
    var leftCount = (text.match(/\\left\b/g) || []).length;
    var rightCount = (text.match(/\\right\b/g) || []).length;
    for (var side = rightCount; side < leftCount; side += 1) text += "\\right.";
    return text.trim();
  }

  function renderKatex(expression, display, partial) {
    var source = partial ? preparePartialMath(expression) : expression;
    if (partial && !source) return "";
    var katex = window.katex;
    if (katex && typeof katex.renderToString === "function") {
      try {
        return katex.renderToString(source, {
          displayMode: !!display,
          throwOnError: false,
          strict: "ignore",
          trust: false,
          errorColor: partial ? "inherit" : "#f07575"
        });
      } catch (err) {
        /* fall through to readable plain fallback */
      }
    }
    return '<code class="math-fallback">' + escapeHtml(source) + "</code>";
  }

  function findInlineMathEnd(text, start) {
    var lineEnd = text.indexOf("\n", start + 1);
    if (lineEnd === -1) lineEnd = text.length;
    for (var index = start + 1; index < lineEnd; index += 1) {
      if (text[index] === "\\") {
        index += 1;
        continue;
      }
      if (text[index] !== "$") continue;
      if (index === start + 1) return -1;
      var next = text[index + 1] || "";
      if (/[0-9A-Za-z]/.test(next)) continue;
      if (next === "$") continue;
      var expression = text.slice(start + 1, index);
      var trimmed = expression.trim();
      if (!trimmed) continue;
      // Avoid treating currency like "$100 every month ... $5" as math, while
      // still accepting spaced inline math such as "$ P $" / "$ FV = ... $".
      if (/^[\d\s]/.test(expression) && !/[\\^_=+\-*/<>]/.test(expression)) {
        if (!/^[A-Za-z](?:_[A-Za-z0-9]+)?$/.test(trimmed)) continue;
      }
      return index;
    }
    return -1;
  }

  function protectMath(source, streaming) {
    var text = String(source == null ? "" : source);
    var expressions = [];
    function add(expression, display, partial) {
      expressions.push({ expression: expression, display: !!display, partial: !!partial });
      return "@@RACONMATH" + (expressions.length - 1) + "@@";
    }
    function processChunk(chunk, allowUnclosed) {
      var out = "";
      var index = 0;
      while (index < chunk.length) {
        var char = chunk[index];
        if (char === "`") {
          var ticks = /^`+/.exec(chunk.slice(index));
          var run = ticks ? ticks[0] : "`";
          var close = chunk.indexOf(run, index + run.length);
          if (close !== -1) {
            out += chunk.slice(index, close + run.length);
            index = close + run.length;
            continue;
          }
        }
        if (char === "\\") {
          if (chunk.slice(index, index + 2) === "\\[") {
            var displayEnd = chunk.indexOf("\\]", index + 2);
            if (displayEnd !== -1 && chunk.slice(index + 2, displayEnd).trim()) {
              out += add(chunk.slice(index + 2, displayEnd), true);
              index = displayEnd + 2;
              continue;
            }
            var openDisplay = chunk.slice(index + 2);
            if (allowUnclosed && openDisplay.trim()) {
              out += add(openDisplay, true, true);
              index = chunk.length;
              continue;
            }
          }
          if (chunk.slice(index, index + 2) === "\\(") {
            var inlineEnd = chunk.indexOf("\\)", index + 2);
            if (inlineEnd !== -1 && chunk.slice(index + 2, inlineEnd).trim()) {
              out += add(chunk.slice(index + 2, inlineEnd), false);
              index = inlineEnd + 2;
              continue;
            }
            var openInline = chunk.slice(index + 2);
            if (allowUnclosed && openInline.trim()) {
              out += add(openInline, false, true);
              index = chunk.length;
              continue;
            }
          }
          out += chunk.slice(index, Math.min(index + 2, chunk.length));
          index += index + 1 < chunk.length ? 2 : 1;
          continue;
        }
        if (chunk.slice(index, index + 2) === "$$") {
          var doubleEnd = chunk.indexOf("$$", index + 2);
          if (doubleEnd !== -1 && chunk.slice(index + 2, doubleEnd).trim()) {
            out += add(chunk.slice(index + 2, doubleEnd), true);
            index = doubleEnd + 2;
            continue;
          }
          var openBlock = chunk.slice(index + 2);
          if (allowUnclosed && openBlock.trim()) {
            out += add(openBlock, true, true);
            index = chunk.length;
            continue;
          }
        }
        if (char === "$") {
          var dollarEnd = findInlineMathEnd(chunk, index);
          if (dollarEnd !== -1) {
            out += add(chunk.slice(index + 1, dollarEnd), false);
            index = dollarEnd + 1;
            continue;
          }
          if (allowUnclosed) {
            var lineEnd = chunk.indexOf("\n", index + 1);
            if (lineEnd === -1) lineEnd = chunk.length;
            var partialExpr = chunk.slice(index + 1, lineEnd);
            var partialTrimmed = partialExpr.trim();
            // Avoid turning currency like "$100" into math while streaming.
            if (partialTrimmed && !/^\d/.test(partialTrimmed)) {
              out += add(partialExpr, false, true);
              index = lineEnd;
              continue;
            }
          }
        }
        out += char;
        index += 1;
      }
      return out;
    }

    var lines = text.split("\n");
    var outLines = [];
    var buffer = [];
    var inFence = false;
    function flush(allowUnclosed) {
      if (!buffer.length) return;
      outLines.push(processChunk(buffer.join("\n"), Boolean(streaming && allowUnclosed)));
      buffer = [];
    }
    for (var lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      var line = lines[lineIndex];
      if (/^```/.test(line)) {
        if (!inFence) flush(false);
        inFence = !inFence;
        outLines.push(line);
      } else if (inFence) {
        outLines.push(line);
      } else {
        buffer.push(line);
      }
    }
    flush(!inFence);
    return { text: outLines.join("\n"), expressions: expressions };
  }

  function restoreMath(html, expressions) {
    if (!expressions.length) return html;
    return html.replace(/@@RACONMATH(\d+)@@/g, function (match, rawIndex) {
      var entry = expressions[Number(rawIndex)];
      if (!entry) return match;
      return renderKatex(entry.expression, entry.display, entry.partial);
    });
  }

  function renderMarkdown(source) {
    var protectedMath = protectMath(stripThinking(source), false);
    return restoreMath(
      renderMarkdownCore(protectedMath.text),
      protectedMath.expressions
    );
  }

  function renderStreamingMarkdown(source) {
    var protectedMath = protectMath(stripThinking(source), true);
    return restoreMath(
      renderMarkdownCore(protectedMath.text),
      protectedMath.expressions
    );
  }

  function renderPlainTextWithMath(source) {
    var protectedMath = protectMath(String(source == null ? "" : source));
    var html = escapeHtml(protectedMath.text).replace(/\n/g, "<br>");
    return restoreMath(html, protectedMath.expressions);
  }

  function renderMarkdownCore(source) {
    var lines = source.replace(/\r\n/g, "\n").split("\n");
    var html = "";
    var i = 0;

    while (i < lines.length) {
      var line = lines[i];

      var fence = line.match(/^```([\w+-]*)\s*$/);
      if (fence) {
        var body = [];
        i += 1;
        while (i < lines.length && !/^```\s*$/.test(lines[i])) {
          body.push(lines[i]);
          i += 1;
        }
        i += 1;
        var lang = (fence[1] || "").trim();
        html += codeBlockHtml(body.join("\n"), lang);
        continue;
      }

      if (!line.trim()) {
        i += 1;
        continue;
      }

      var mathOnly = line.trim().match(/^@@RACONMATH(\d+)@@$/);
      if (mathOnly) {
        html += '<div class="math-block">' + line.trim() + "</div>";
        i += 1;
        continue;
      }

      var heading = line.match(/^(#{1,4})\s+(.*)$/);
      if (heading) {
        var level = heading[1].length;
        html += "<h" + level + ">" + inlineMarkdown(heading[2]) + "</h" + level + ">";
        i += 1;
        continue;
      }

      if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) {
        html += "<hr>";
        i += 1;
        continue;
      }

      if (/^>\s?/.test(line)) {
        var quote = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          quote.push(lines[i].replace(/^>\s?/, ""));
          i += 1;
        }
        html += "<blockquote>" + renderMarkdownCore(quote.join("\n")) + "</blockquote>";
        continue;
      }

      if (line.indexOf("|") !== -1 && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
        var header = splitRow(line);
        i += 2;
        var rows = [];
        while (i < lines.length && lines[i].indexOf("|") !== -1 && lines[i].trim()) {
          rows.push(splitRow(lines[i]));
          i += 1;
        }
        html +=
          "<table><thead><tr>" +
          header.map(function (cell) {
            return "<th>" + inlineMarkdown(cell) + "</th>";
          }).join("") +
          "</tr></thead><tbody>" +
          rows.map(function (row) {
            return (
              "<tr>" +
              row.map(function (cell) {
                return "<td>" + inlineMarkdown(cell) + "</td>";
              }).join("") +
              "</tr>"
            );
          }).join("") +
          "</tbody></table>";
        continue;
      }

      if (/^\s*[-*+]\s+/.test(line)) {
        var bullets = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          bullets.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
          i += 1;
        }
        html +=
          "<ul>" +
          bullets.map(function (item) {
            return "<li>" + inlineMarkdown(item) + "</li>";
          }).join("") +
          "</ul>";
        continue;
      }

      if (/^\s*\d+[.)]\s+/.test(line)) {
        var numbers = [];
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          numbers.push(lines[i].replace(/^\s*\d+[.)]\s+/, ""));
          i += 1;
        }
        html +=
          "<ol>" +
          numbers.map(function (item) {
            return "<li>" + inlineMarkdown(item) + "</li>";
          }).join("") +
          "</ol>";
        continue;
      }

      var paragraph = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,4}\s|```|>\s?|\s*[-*+]\s|\s*\d+[.)]\s)/.test(lines[i]) &&
        !(lines[i].indexOf("|") !== -1 && i + 1 < lines.length && isTableDivider(lines[i + 1]))
      ) {
        paragraph.push(lines[i]);
        i += 1;
      }
      if (paragraph.length) {
        html += "<p>" + inlineMarkdown(paragraph.join("\n")).replace(/\n/g, "<br>") + "</p>";
      } else {
        i += 1;
      }
    }

    return html;
  }

  /* --------------------------------------------------------------- render */

  function nearBottom() {
    var box = el.messages;
    return box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  }

  function scrollToBottom(force) {
    if (force || nearBottom()) {
      el.messages.scrollTop = el.messages.scrollHeight;
    }
  }

  function sourceBadge(message) {
    var badge = make("span", "badge");
    if (message.source === "node" || message.source === "cache") {
      badge.className = "badge badge--node";
      badge.textContent = "RACoN";
      return badge;
    }
    if (message.source === "server") {
      badge.className = "badge badge--server";
      badge.textContent = "RACoN";
      return badge;
    }
    if (message.source === "user") {
      badge.textContent = "you";
      return badge;
    }
    return null;
  }

  function messageElement(message) {
    var role = message.role === "user" ? "user" : "assistant";
    var row = make("article", "msg msg--" + role);

    var avatar = make("div", "avatar" + (role === "assistant" ? " avatar--bot" : ""));
    if (role === "assistant") {
      var mark = document.createElement("img");
      mark.src = "/chat/assets/racon-avatar-64.webp";
      mark.alt = "";
      mark.width = 34;
      mark.height = 34;
      mark.loading = "lazy";
      mark.decoding = "async";
      avatar.appendChild(mark);
    } else {
      avatar.textContent = initials(
        state.sharedView
          ? state.sharedOwner || "Shared"
          : state.user
            ? state.user.display_name || state.user.email
            : "You"
      );
    }
    avatar.setAttribute("aria-hidden", "true");

    var bubble = make("div", "bubble");
    var body = make("div", "msg-body");
    if (role === "user") {
      body.innerHTML = renderPlainTextWithMath(message.content || "");
    } else {
      body.innerHTML = renderMarkdown(message.content || "");
    }
    bubble.appendChild(body);

    var meta = make("div", "msg-meta");
    var badge = sourceBadge(message);
    if (badge) meta.appendChild(badge);
    if (role === "assistant" && message.sources && message.sources.length) {
      var webBadge = make("span", "badge badge--web", "web");
      meta.appendChild(webBadge);
    }
    if (role === "assistant" && message.rag_sources && message.rag_sources.length) {
      meta.appendChild(make("span", "badge badge--rag", "docs"));
    }
    if (role === "assistant") {
      meta.appendChild(createSpeakButton(function () {
        return message.content || "";
      }));
      var copy = make("button", "copy-btn", "Copy");
      copy.type = "button";
      copy.addEventListener("click", function () {
        var text = message.content || "";
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function () {
            toast("Copied to clipboard");
          }, function () {
            toast("Could not copy");
          });
        }
      });
      meta.appendChild(copy);
    }
    bubble.appendChild(meta);

    var combinedSources = (message.rag_sources || []).concat(message.sources || []);
    var sourcesNode = sourcesElement(combinedSources);
    if (sourcesNode) bubble.appendChild(sourcesNode);

    row.appendChild(avatar);
    row.appendChild(bubble);
    return row;
  }

  function sourcesElement(sources) {
    if (!sources || !sources.length) return null;
    var wrap = make("div", "msg-sources");
    wrap.appendChild(make("div", "sources-title", "Sources"));
    var list = make("ol", "sources-list");
    sources.forEach(function (source) {
      var item = make("li", "source-item");
      var isRag = !!(source && (source.type === "rag" || source.document_id || source.filename));
      if (isRag) {
        var label = make("strong", null,
          (source.index ? "[" + source.index + "] " : "") +
          String(source.title || source.filename || "Document"));
        item.appendChild(label);
        var ragDetail = [];
        if (source.filename) ragDetail.push(String(source.filename));
        if (source.page) ragDetail.push(String(source.page));
        if (ragDetail.length) {
          item.appendChild(make("span", "source-snippet", " " + ragDetail.join(" · ")));
        }
        if (source.snippet) {
          item.appendChild(make("span", "source-snippet", " " + String(source.snippet).slice(0, 180)));
        }
        list.appendChild(item);
        return;
      }
      var url = String((source && source.url) || "");
      var link = document.createElement("a");
      link.textContent = String((source && source.title) || url || "Source");
      if (/^https?:\/\//i.test(url)) {
        link.href = url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
      item.appendChild(link);
      var detail = [];
      if (source && source.engine) detail.push(String(source.engine));
      if (source && source.snippet) detail.push(String(source.snippet).slice(0, 180));
      if (detail.length) {
        item.appendChild(make("span", "source-snippet", detail.join(" · ")));
      }
      list.appendChild(item);
    });
    wrap.appendChild(list);
    return wrap;
  }

  function renderEmpty() {
    el.inner.innerHTML = "";
    var wrap = make("div", "empty");
    wrap.appendChild(make("h2", null, "Ask the network."));
    wrap.appendChild(
      make("p", null, "Ask anything — your RACoN network answers.")
    );
    var starters = make("div", "starters");
    STARTERS.forEach(function (text) {
      var chip = make("button", "starter", text);
      chip.type = "button";
      chip.addEventListener("click", function () {
        el.input.value = text;
        autoGrow();
        send();
      });
      starters.appendChild(chip);
    });
    wrap.appendChild(starters);
    el.inner.appendChild(wrap);
    el.convTitle.textContent = "New chat";
    updateShareButton();
  }

  function renderMessages(messages) {
    el.inner.innerHTML = "";
    if (!messages.length) {
      if (state.sharedView) {
        renderSharedMessage(
          (el.convTitle.textContent || "Shared chat"),
          "This shared chat has no messages."
        );
        return;
      }
      renderEmpty();
      return;
    }
    messages.forEach(function (message) {
      el.inner.appendChild(messageElement(message));
    });
    scrollToBottom(true);
  }

  function renderConversations() {
    el.convList.innerHTML = "";
    if (!state.conversations.length) {
      el.convList.appendChild(make("div", "conv-empty", "No chats yet."));
      return;
    }
    state.conversations.forEach(function (conversation) {
      var row = make("div", "conv" + (conversation.id === state.activeId ? " is-active" : ""));

      var open = make("button", "conv-title", conversation.title || "Untitled chat");
      open.type = "button";
      open.addEventListener("click", function () {
        openConversation(conversation.id);
        closeDrawer();
      });

      var del = make("button", "conv-del");
      del.type = "button";
      del.setAttribute("aria-label", "Delete chat");
      del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
      del.addEventListener("click", function () {
        removeConversation(conversation.id);
      });

      row.appendChild(open);
      row.appendChild(del);
      el.convList.appendChild(row);
    });
    updateShareButton();
  }

  function renderNetwork() {
    var net = state.network;
    el.netCard.innerHTML = "";
    var row = make("div", "net-row");
    var dot = make("span", "dot");
    var text = make("span");
    var detail = make("div", "net-detail");
    var free = Number((net && net.free_count) || 0);
    var online = Number((net && net.online_count) || 0);

    if (!net || !net.reachable) {
      dot.className = "dot is-warn";
      text.textContent = "Coordinator unreachable";
    } else if (free > 0) {
      dot.className = "dot is-live";
      text.textContent = free + (free === 1 ? " node free" : " nodes free");
    } else if (online > 0) {
      dot.className = "dot is-warn";
      text.textContent = "No free node";
    } else {
      dot.className = "dot is-warn";
      text.textContent = "No workers online";
    }
    row.appendChild(dot);
    row.appendChild(text);
    el.netCard.appendChild(row);

    if (net && net.reachable) {
      if (online > 0) {
        detail.textContent = online + (online === 1 ? " worker online" : " workers online") + " · " + free + " free";
      } else {
        detail.textContent = "Server model fallback available";
      }
      el.netCard.appendChild(detail);
    }

    el.status.textContent =
      net && net.reachable
        ? (free > 0
          ? free + (free === 1 ? " node" : " nodes") + " ready"
          : online > 0
            ? online + (online === 1 ? " worker" : " workers") + " online"
            : "RACoN online")
        : "RACoN online";
  }

  var networkRefreshing = false;
  var networkFailures = 0;

  async function refreshNetwork() {
    if (networkRefreshing || document.hidden) return;
    networkRefreshing = true;
    try {
      var net = await api("/chat/api/network");
      state.network = net;
      networkFailures = 0;
    } catch (err) {
      networkFailures += 1;
      if (networkFailures >= 2) state.network = null;
    } finally {
      networkRefreshing = false;
      renderNetwork();
    }
  }

  function renderMemories(items) {
    el.memoryList.innerHTML = "";
    if (!items || !items.length) {
      el.memoryList.appendChild(
        make("div", "memory-empty", "No memories yet. Try saying “remember that I prefer concise answers”.")
      );
      return;
    }
    items.forEach(function (item) {
      var row = make("div", "memory-item");
      row.appendChild(make("div", "memory-item-text", String(item.content || "")));
      var del = make("button", "memory-del", "×");
      del.type = "button";
      del.setAttribute("aria-label", "Forget memory");
      del.addEventListener("click", function () {
        removeMemory(item.id);
      });
      row.appendChild(del);
      el.memoryList.appendChild(row);
    });
  }

  async function loadMemory() {
    if (!state.user) {
      el.memoryAuthNote.hidden = false;
      el.memoryForm.hidden = true;
      el.memoryList.hidden = true;
      el.memoryError.hidden = true;
      return;
    }
    el.memoryAuthNote.hidden = true;
    el.memoryForm.hidden = false;
    el.memoryList.hidden = false;
    try {
      var data = await api("/chat/api/memory");
      renderMemories(data.memories || []);
    } catch (err) {
      el.memoryError.textContent = err.message || "Could not load memory.";
      el.memoryError.hidden = false;
    }
  }

  async function removeMemory(memoryId) {
    try {
      var data = await api("/chat/api/memory/" + encodeURIComponent(memoryId), {
        method: "DELETE"
      });
      renderMemories(data.memories || []);
      toast("Memory removed");
    } catch (err) {
      el.memoryError.textContent = err.message || "Could not remove memory.";
      el.memoryError.hidden = false;
    }
  }

  async function submitMemory(event) {
    event.preventDefault();
    var content = el.memoryInput.value.trim();
    if (!content) return;
    el.memoryError.hidden = true;
    el.memoryAdd.disabled = true;
    try {
      var data = await api("/chat/api/memory", {
        method: "POST",
        body: JSON.stringify({ content: content })
      });
      el.memoryInput.value = "";
      renderMemories(data.memories || []);
      toast(data.created ? "Memory saved" : "Memory updated");
    } catch (err) {
      el.memoryError.textContent = err.message || "Could not save memory.";
      el.memoryError.hidden = false;
    } finally {
      el.memoryAdd.disabled = false;
    }
  }

  function openMemory() {
    if (!el.memoryModal) return;
    el.memoryModal.hidden = false;
    el.memoryError.hidden = true;
    loadMemory();
    if (state.user && el.memoryInput) {
      window.setTimeout(function () {
        el.memoryInput.focus();
      }, 30);
    }
  }

  function closeMemory() {
    if (!el.memoryModal) return;
    el.memoryModal.hidden = true;
    el.memoryError.hidden = true;
  }

  function renderAccount() {
    el.account.innerHTML = "";
    if (state.user) {
      var avatar = make("div", "avatar", initials(state.user.display_name || state.user.email));
      var meta = make("div", "account-meta");
      var name = make("a", "account-name", state.user.display_name || state.user.email);
      name.href = "/chat/profile";
      name.title = "Profile and API keys";
      meta.appendChild(name);
      meta.appendChild(make("div", "account-sub", state.user.email));
      var links = make("div", "account-links");
      var knowledge = make("a", "link-btn", "Knowledge base");
      knowledge.href = "/chat/rag";
      links.appendChild(knowledge);
      var profile = make("a", "link-btn", "Profile · API keys");
      profile.href = "/chat/profile";
      links.appendChild(profile);
      var out = make("button", "link-btn", "Sign out");
      out.type = "button";
      out.addEventListener("click", signOut);
      links.appendChild(out);
      el.account.appendChild(avatar);
      el.account.appendChild(meta);
      el.account.appendChild(links);
      return;
    }
    var guestAvatar = make("div", "avatar", "You");
    var guestMeta = make("div", "account-meta");
    guestMeta.appendChild(make("div", "account-name", "Guest"));
    guestMeta.appendChild(make("div", "account-sub", "Sign in to keep your chats"));
    var signIn = make("button", "link-btn", "Sign in");
    signIn.type = "button";
    signIn.addEventListener("click", function () {
      openAuth("login", "Sign in or create an account to keep your chats.");
    });
    el.account.appendChild(guestAvatar);
    el.account.appendChild(guestMeta);
    el.account.appendChild(signIn);
  }

  function renderAllowance() {
    var allowance = state.allowance;
    if (!allowance || allowance.remaining === null || state.user) {
      el.allowance.hidden = true;
      return;
    }
    el.allowance.hidden = false;
    el.allowance.innerHTML = "";
    el.allowance.className = "allowance" + (allowance.remaining === 0 ? " is-out" : "");

    var label = make("span");
    if (allowance.remaining === 0) {
      label.textContent = "You have used all " + allowance.limit + " free prompts.";
    } else {
      label.textContent =
        allowance.remaining + " of " + allowance.limit + " free prompts left";
    }
    el.allowance.appendChild(label);

    var right = make("span");
    right.style.display = "inline-flex";
    right.style.alignItems = "center";
    right.style.gap = "10px";

    var pips = make("span", "allowance-pips");
    for (var i = 0; i < allowance.limit; i += 1) {
      pips.appendChild(make("span", "pip" + (i < allowance.used ? " is-used" : "")));
    }
    right.appendChild(pips);

    if (allowance.remaining === 0) {
      var cta = make("button", "link-btn", "Sign in");
      cta.type = "button";
      cta.addEventListener("click", function () {
        openAuth("login", "Sign in or create an account to keep chatting.");
      });
      right.appendChild(cta);
    }
    el.allowance.appendChild(right);

    el.input.disabled = allowance.remaining === 0;
    refreshComposerButtons();
    if (allowance.remaining === 0) {
      el.input.placeholder = "Sign in to keep chatting";
    } else {
      el.input.placeholder = "Ask RACoN anything…";
    }
  }

  /* ----------------------------------------------------------------- data */

  async function loadConversations() {
    try {
      var data = await api("/chat/api/conversations");
      state.conversations = data.conversations || [];
    } catch (err) {
      state.conversations = [];
    }
    renderConversations();
  }

  async function openConversation(id) {
    if (state.sending) return;
    try {
      var data = await api("/chat/api/conversations/" + encodeURIComponent(id) + "/messages");
      state.activeId = id;
      el.convTitle.textContent = (data.conversation && data.conversation.title) || "Chat";
      renderMessages(data.messages || []);
      renderConversations();
      updateShareButton();
    } catch (err) {
      toast(err.message);
    }
  }

  async function removeConversation(id) {
    try {
      await api("/chat/api/conversations/" + encodeURIComponent(id), { method: "DELETE" });
      state.conversations = state.conversations.filter(function (item) {
        return item.id !== id;
      });
      if (state.activeId === id) {
        state.activeId = null;
        renderEmpty();
      }
      renderConversations();
    } catch (err) {
      toast(err.message);
    }
  }

  function startNewChat() {
    if (state.sending) return;
    state.activeId = null;
    renderEmpty();
    renderConversations();
    updateShareButton();
    el.input.focus();
  }

  /* -------------------------------------------------------------- sending */

  function autoGrow() {
    el.input.style.height = "auto";
    el.input.style.height = Math.min(el.input.scrollHeight, 190) + "px";
  }

  function setSending(value) {
    state.sending = value;
    refreshComposerButtons();
    if (el.stop) {
      el.stop.hidden = !value;
      el.stop.disabled = !value;
    }
    el.newChat.disabled = value;
  }

  function stopGeneration() {
    if (!state.abortController) return;
    if (el.stop) el.stop.disabled = true;
    try {
      state.abortController.abort();
    } catch (err) {
      /* already aborted */
    }
  }

  function streamFrame(text, onFrame) {
    var chunks = text.split("\n");
    var data = [];
    chunks.forEach(function (line) {
      if (line.indexOf("data:") === 0) {
        data.push(line.slice(5).trim());
      }
    });
    if (!data.length) return;
    var payload = data.join("\n");
    if (payload === "[DONE]") return;
    try {
      onFrame(JSON.parse(payload));
    } catch (err) {
      /* a partial frame is not fatal */
    }
  }

  async function send(options) {
    var voiceTurn = !!(options && options.voiceTurn === true);
    var content = el.input.value.trim();
    if (!content || state.sending) {
      if (voiceTurn) setVoiceStage("idle");
      return;
    }

    if (state.allowance && state.allowance.remaining === 0 && !state.user) {
      if (voiceTurn) setVoiceStage("idle");
      openAuth("login", "Sign in or create an account to keep chatting.");
      return;
    }

    if (!state.activeId && el.inner.querySelector(".empty")) {
      el.inner.innerHTML = "";
    }

    stopSpeaking();
    el.input.value = "";
    autoGrow();
    setSending(true);
    if (voiceTurn) setVoiceStage("thinking");

    var userMessage = { role: "user", content: content, source: "user" };
    el.inner.appendChild(messageElement(userMessage));
    scrollToBottom(true);

    var pending = {
      role: "assistant", content: "", source: "", node_id: "",
      sources: [], ragSources: [], webUsed: false, ragUsed: false
    };
    var row = messageElement(pending);
    var bubble = row.querySelector(".bubble");
    var body = row.querySelector(".msg-body");
    var meta = row.querySelector(".msg-meta");
    var sourcesHost = make("div", "msg-sources-host");
    bubble.appendChild(sourcesHost);
    function updateSources() {
      sourcesHost.innerHTML = "";
      var node = sourcesElement((pending.ragSources || []).concat(pending.sources || []));
      if (node) sourcesHost.appendChild(node);
    }
    body.appendChild(typingIndicator("Thinking"));
    row.classList.add("is-thinking");
    el.inner.appendChild(row);
    scrollToBottom(true);

    var buffer = "";
    var dirty = false;
    var rendered = false;
    var frame = null;
    var controller = new AbortController();
    state.abortController = controller;

    function paint() {
      frame = null;
      if (!dirty) return;
      dirty = false;
      body.innerHTML = renderStreamingMarkdown(pending.content);
      rendered = true;
      row.classList.remove("is-thinking");
      row.classList.add("has-answer");
      if (state.voiceStage === "thinking") hideVoiceStage();
      scrollToBottom(false);
    }

    function updateMeta() {
      meta.innerHTML = "";
      var badge = sourceBadge(pending);
      if (badge) meta.appendChild(badge);
      if (pending.webUsed) meta.appendChild(make("span", "badge badge--web", "web"));
      if (pending.ragUsed || (pending.ragSources && pending.ragSources.length)) {
        meta.appendChild(make("span", "badge badge--rag", "docs"));
      }
      meta.appendChild(createSpeakButton(function () {
        return pending.content || "";
      }));
      var copy = make("button", "copy-btn", "Copy");
      copy.type = "button";
      copy.addEventListener("click", function () {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(pending.content).then(function () {
            toast("Copied to clipboard");
          }, function () {
            toast("Could not copy");
          });
        }
      });
      meta.appendChild(copy);
    }

    try {
      var response = await fetch("/chat/api/messages", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          conversation_id: state.activeId,
          content: content,
          web_search: state.webMode,
          rag_mode: state.ragMode
        })
      });

      if (!response.ok) {
        var failure = null;
        try {
          failure = await response.json();
        } catch (err) {
          failure = null;
        }
        var code = failure && failure.error && failure.error.code;
        var message =
          (failure && failure.error && failure.error.message) || "The message could not be sent.";
        row.remove();
        if (code === "login_required") {
          var limit = state.allowance ? state.allowance.limit : 3;
          state.allowance = { limit: limit, used: limit, remaining: 0 };
          renderAllowance();
          openAuth("login", message);
        } else {
          el.inner.appendChild(errorElement(message));
          el.input.value = content;
          autoGrow();
          toast(message);
        }
        return;
      }

      var reader = response.body.getReader();
      var decoder = new TextDecoder();
      var leftover = "";

      while (true) {
        var result = await reader.read();
        if (result.done) break;
        leftover += decoder.decode(result.value, { stream: true });
        var index = leftover.indexOf("\n\n");
        while (index !== -1) {
          var chunk = leftover.slice(0, index);
          leftover = leftover.slice(index + 2);
          streamFrame(chunk, function (event) {
            if (event.type === "meta") {
              pending.source = event.source || pending.source;
              pending.node_id = event.node_id || "";
              pending.webUsed = !!event.web_used;
              if (event.web_sources && event.web_sources.length) {
                pending.sources = event.web_sources;
              }
              pending.ragUsed = !!event.rag_used;
              if (event.rag_sources && event.rag_sources.length) {
                pending.ragSources = event.rag_sources;
              }
              if (event.saved_memories && event.saved_memories.length) {
                toast("Memory saved: " + String(event.saved_memories[0].content || "").slice(0, 80));
                if (el.memoryModal && !el.memoryModal.hidden) loadMemory();
              }
              if (state.activeId !== event.conversation_id) {
                state.activeId = event.conversation_id;
              }
              updateSources();
              updateMeta();
            } else if (event.type === "delta") {
              pending.content += event.content || "";
              dirty = true;
              if (!frame) frame = window.requestAnimationFrame(paint);
            } else if (event.type === "done") {
              if (event.allowance) {
                state.allowance = event.allowance;
                renderAllowance();
              }
            } else if (event.type === "error") {
              body.appendChild(errorElement(event.message || "The answer failed."));
            }
          });
          index = leftover.indexOf("\n\n");
        }
      }
      // Flush a trailing frame that arrived without its "\n\n" terminator.
      if (leftover.trim()) {
        streamFrame(leftover.trim(), function (event) {
          if (event.type === "delta") {
            pending.content += event.content || "";
            dirty = true;
          } else if (event.type === "done" && event.allowance) {
            state.allowance = event.allowance;
            renderAllowance();
          }
        });
      }

      if (frame) {
        window.cancelAnimationFrame(frame);
        frame = null;
      }
      // Flush whatever arrived before deciding anything. A trailing delta can be
      // sitting behind an un-painted requestAnimationFrame when the stream ends,
      // and must never be mistaken for an empty answer.
      paint();
      var finalText = (pending.content || "").trim();
      if (finalText) {
        // Switch from optimistic streaming math to strict final rendering so the
        // message matches what a reload will render.
        body.innerHTML = renderMarkdown(pending.content);
      } else {
        body.innerHTML = "";
        body.appendChild(loadingFailure());
      }
      updateMeta();
      if ((voiceTurn || state.voiceAutoSpeak) && finalText) {
        speakText(finalText, { auto: true });
      } else if (voiceTurn) {
        hideVoiceStage();
      }
      await loadConversations();
    } catch (err) {
      if (controller.signal.aborted || (err && err.name === "AbortError")) {
        if (frame) {
          window.cancelAnimationFrame(frame);
          frame = null;
        }
        if ((pending.content || "").trim()) {
          body.innerHTML = renderMarkdown(pending.content);
          updateMeta();
        } else {
          row.remove();
        }
        toast("Generation stopped");
        loadConversations();
      } else {
        row.remove();
        el.inner.appendChild(errorElement(err.message || "The connection dropped."));
        el.input.value = content;
        autoGrow();
      }
    } finally {
      if (state.abortController === controller) state.abortController = null;
      if (state.voiceStage === "thinking") hideVoiceStage();
      setSending(false);
      renderAllowance();
      scrollToBottom(false);
      refreshNetwork();
      el.input.focus();
    }
  }

  function loadingFailure() {
    var wrap = make("div", "msg-loading-failed");
    wrap.appendChild(typingIndicator(""));
    wrap.appendChild(make("span", "msg-loading-text", "Couldn't reach RACoN. Try sending again."));
    var retry = make("button", "link-btn msg-retry", "Retry");
    retry.type = "button";
    retry.addEventListener("click", function () {
      send();
    });
    wrap.appendChild(retry);
    return wrap;
  }

  function errorElement(message) {
    var wrap = make("div", "msg msg--assistant");
    var bubble = make("div", "bubble");
    bubble.appendChild(make("div", "msg-error", message));
    wrap.appendChild(bubble);
    return wrap;
  }

  /* ----------------------------------------------------------------- auth */

  function setAuthMode(mode) {
    state.authMode = mode;
    var isSignup = mode === "signup";
    el.tabLogin.classList.toggle("is-active", !isSignup);
    el.tabSignup.classList.toggle("is-active", isSignup);
    el.tabLogin.setAttribute("aria-selected", String(!isSignup));
    el.tabSignup.setAttribute("aria-selected", String(isSignup));
    el.nameField.hidden = !isSignup;
    el.authSubmit.textContent = isSignup ? "Create account" : "Sign in";
    el.authPassword.setAttribute(
      "autocomplete",
      isSignup ? "new-password" : "current-password"
    );
    el.authError.hidden = true;
  }

  function openAuth(mode, lead) {
    setAuthMode(mode || "login");
    el.authLead.textContent = lead || "Sign in or create an account to continue.";
    el.modal.hidden = false;
    window.setTimeout(function () {
      (mode === "signup" ? el.authName : el.authEmail).focus();
    }, 30);
  }

  function closeAuth() {
    el.modal.hidden = true;
    el.authError.hidden = true;
  }

  function applyGoogleAuth(enabled) {
    state.googleAuthEnabled = !!enabled;
    if (el.googleAuth) {
      el.googleAuth.hidden = !enabled;
      var href = "/chat/api/auth/google/start";
      if (state.sharedToken) {
        href += "?next=" + encodeURIComponent(window.location.pathname);
      }
      el.googleAuth.href = href;
    }
    if (el.authDivider) el.authDivider.hidden = !enabled;
  }

  function authErrorMessage(code) {
    var messages = {
      google_cancelled: "Google sign-in was cancelled.",
      google_state: "Google sign-in expired. Please try again.",
      google_email_unverified: "Google did not verify that email address.",
      google_invalid_email: "Google did not return a valid email address.",
      google_not_configured: "Google sign-in is not configured yet.",
      google_unreachable: "Could not reach Google. Check your connection and try again.",
      google_token_failed: "Google sign-in could not be completed. Please try again.",
      google_profile_failed: "Google did not share your profile. Please try again.",
      google_failed: "Google sign-in failed. Please try again."
    };
    return messages[code] || "Google sign-in failed. Please try again.";
  }

  function handleAuthErrorFromUrl() {
    if (!window.URLSearchParams) return;
    var params = new URLSearchParams(window.location.search);
    var code = params.get("auth_error");
    if (!code) return;
    openAuth("login", "Sign in or create an account to continue.");
    el.authError.textContent = authErrorMessage(code);
    el.authError.hidden = false;
    params.delete("auth_error");
    var query = params.toString();
    var next = window.location.pathname + (query ? "?" + query : "") + window.location.hash;
    try {
      window.history.replaceState(null, "", next);
    } catch (err) {
      /* history unavailable */
    }
  }

  async function submitAuth(event) {
    event.preventDefault();
    el.authError.hidden = true;
    el.authSubmit.disabled = true;
    var path = state.authMode === "signup" ? "/chat/api/auth/signup" : "/chat/api/auth/login";
    try {
      var data = await api(path, {
        method: "POST",
        body: JSON.stringify({
          email: el.authEmail.value,
          password: el.authPassword.value,
          display_name: state.authMode === "signup" ? el.authName.value : null
        })
      });
      state.user = data.user;
      state.allowance = null;
      el.authPassword.value = "";
      closeAuth();
      renderAccount();
      renderAllowance();
      if (state.sharedToken) {
        await loadSharedView(state.sharedToken);
        toast("Signed in.");
        return;
      }
      el.input.disabled = false;
      el.input.placeholder = "Ask RACoN anything…";
      await loadConversations();
      if (data.claimed_conversations) {
        toast("Signed in. Your earlier chats are in the sidebar.");
      } else {
        toast("Signed in.");
      }
    } catch (err) {
      el.authError.textContent = err.message;
      el.authError.hidden = false;
    } finally {
      el.authSubmit.disabled = false;
    }
  }

  async function signOut() {
    try {
      await api("/chat/api/auth/logout", { method: "POST" });
    } catch (err) {
      /* signing out locally is enough */
    }
    state.user = null;
    state.activeId = null;
    state.conversations = [];
    renderAccount();
    renderEmpty();
    renderConversations();
    await bootstrap();
    toast("Signed out.");
  }

  /* --------------------------------------------------------------- drawer */

  function isCollapsed() {
    return el.app.classList.contains("is-sidebar-collapsed");
  }

  function openDrawer() {
    el.app.classList.add("is-drawer-open");
    el.scrim.hidden = false;
  }

  function closeDrawer() {
    el.app.classList.remove("is-drawer-open");
    el.scrim.hidden = true;
  }

  function toggleSidebar() {
    if (window.innerWidth <= 860) {
      if (el.app.classList.contains("is-drawer-open")) {
        closeDrawer();
      } else {
        openDrawer();
      }
      return;
    }
    el.app.classList.toggle("is-sidebar-collapsed");
    syncSidebarAttributes();
  }

  function syncSidebarAttributes() {
    if (window.innerWidth > 860) {
      el.sidebar.setAttribute("aria-hidden", String(isCollapsed()));
      el.sidebarOpen.setAttribute("aria-expanded", String(!isCollapsed()));
      if (isCollapsed()) {
        el.sidebar.setAttribute("inert", "");
      } else {
        el.sidebar.removeAttribute("inert");
      }
    } else {
      el.sidebar.setAttribute("aria-hidden", "false");
      el.sidebarOpen.setAttribute(
        "aria-expanded",
        String(el.app.classList.contains("is-drawer-open"))
      );
    }
  }

  /* -------------------------------------------------------------- startup */

  function sharedTokenFromLocation() {
    var match = /^\/chat\/shared\/([^/?#]+)/.exec(window.location.pathname || "");
    if (!match) return "";
    try {
      return decodeURIComponent(match[1]);
    } catch (err) {
      return match[1];
    }
  }

  function updateShareButton() {
    if (!el.shareChat) return;
    el.shareChat.hidden = !(state.activeId && !state.sharedView);
  }

  function renderSharedMessage(title, detail) {
    el.inner.innerHTML = "";
    var wrap = make("div", "empty");
    wrap.appendChild(make("h2", null, title));
    if (detail) wrap.appendChild(make("p", null, detail));
    el.inner.appendChild(wrap);
  }

  async function loadSharedView(token) {
    state.sharedToken = token;
    state.sharedView = true;
    if (el.app) el.app.classList.add("is-shared-view");
    if (el.sharedBanner) el.sharedBanner.hidden = false;
    if (el.shareChat) el.shareChat.hidden = true;
    if (el.sharedCopyBtn) el.sharedCopyBtn.hidden = true;
    if (el.sharedBannerTitle) el.sharedBannerTitle.textContent = "Shared chat";
    if (el.sharedBannerDetail) el.sharedBannerDetail.textContent = "";
    el.convTitle.textContent = "Shared chat";
    try {
      var data = await api("/chat/api/shared/" + encodeURIComponent(token));
      state.sharedData = data;
      state.sharedOwner = (data.share && data.share.shared_by) || "RACoN user";
      el.convTitle.textContent = (data.share && data.share.title) || "Shared chat";
      if (el.sharedBannerTitle) el.sharedBannerTitle.textContent = "Shared chat · read-only";
      if (el.sharedBannerDetail) {
        var bits = ["Shared by " + state.sharedOwner];
        if (data.share && data.share.recipient_email) {
          bits.push("only " + data.share.recipient_email);
        }
        if (data.viewer_is_owner) bits.push("your share link");
        el.sharedBannerDetail.textContent = bits.join(" · ");
      }
      if (el.sharedCopyBtn) el.sharedCopyBtn.hidden = false;
      renderMessages(data.messages || []);
      updateShareButton();
    } catch (err) {
      state.sharedData = null;
      state.sharedOwner = "";
      if (err && (err.status === 401 || err.code === "login_required")) {
        if (el.sharedBannerTitle) el.sharedBannerTitle.textContent = "Shared chat";
        if (el.sharedBannerDetail) el.sharedBannerDetail.textContent = "Sign in to view";
        renderSharedMessage(
          "Sign in to view this shared chat.",
          "Only signed-in RACoN users can open shared threads."
        );
        openAuth("login", "Sign in to view this shared chat.");
      } else {
        if (el.sharedBannerTitle) el.sharedBannerTitle.textContent = "Shared chat unavailable";
        if (el.sharedBannerDetail) el.sharedBannerDetail.textContent = "";
        renderSharedMessage(
          (err && err.message) || "This shared chat could not be loaded.",
          "Ask the owner for a new link if the share was revoked."
        );
      }
    }
  }

  async function loadOwnChats() {
    state.activeId = null;
    state.sharedView = false;
    state.sharedToken = "";
    state.sharedData = null;
    window.location.href = "/chat";
  }

  async function copySharedThread() {
    if (!state.sharedToken) return;
    if (el.sharedCopyBtn) el.sharedCopyBtn.disabled = true;
    try {
      var data = await api(
        "/chat/api/shared/" + encodeURIComponent(state.sharedToken) + "/copy",
        { method: "POST" }
      );
      var count = Number(data.messages_copied || 0);
      toast(
        "Saved to your chats" +
        (count ? " (" + count + " message" + (count === 1 ? "" : "s") + ")" : "")
      );
    } catch (err) {
      if (err && (err.status === 401 || err.code === "login_required")) {
        openAuth("login", "Sign in to save this shared chat.");
      } else {
        toast((err && err.message) || "Could not save the shared chat.");
      }
    } finally {
      if (el.sharedCopyBtn) el.sharedCopyBtn.disabled = false;
    }
  }

  function closeShare() {
    if (!el.shareModal) return;
    el.shareModal.hidden = true;
    if (el.shareError) el.shareError.hidden = true;
    state.shareConversationId = "";
    state.shareData = null;
  }

  function renderShareState(share) {
    state.shareData = share || null;
    if (!share) {
      if (el.shareCurrent) el.shareCurrent.hidden = true;
      if (el.shareEmail) el.shareEmail.value = "";
      if (el.shareSubmit) el.shareSubmit.textContent = "Create share link";
      if (el.shareRegenerate) el.shareRegenerate.hidden = true;
      if (el.shareRevoke) el.shareRevoke.hidden = true;
      return;
    }
    if (el.shareCurrent) el.shareCurrent.hidden = false;
    if (el.shareUrl) el.shareUrl.value = share.url || "";
    if (el.shareEmail) el.shareEmail.value = share.recipient_email || "";
    if (el.shareSubmit) el.shareSubmit.textContent = "Update share";
    if (el.shareRegenerate) el.shareRegenerate.hidden = false;
    if (el.shareRevoke) el.shareRevoke.hidden = false;
    if (el.shareMeta) {
      var bits = [];
      bits.push(
        share.recipient_email
          ? "Only " + share.recipient_email + " can open it"
          : "Any signed-in RACoN user with the link"
      );
      if (share.view_count) {
        bits.push(share.view_count + " view" + (share.view_count === 1 ? "" : "s"));
      }
      if (share.updated_at) {
        bits.push("Updated " + new Date(share.updated_at).toLocaleString());
      }
      el.shareMeta.textContent = bits.join(" · ");
    }
  }

  async function openShare() {
    if (state.sharedView) return;
    if (!state.activeId) {
      toast("Open a chat to share it.");
      return;
    }
    if (!state.user) {
      openAuth("login", "Sign in to share a chat thread.");
      return;
    }
    if (!el.shareModal) return;
    state.shareConversationId = state.activeId;
    el.shareModal.hidden = false;
    if (el.shareError) el.shareError.hidden = true;
    if (el.shareEmail) el.shareEmail.value = "";
    if (el.shareCurrent) el.shareCurrent.hidden = true;
    if (el.shareSubmit) el.shareSubmit.disabled = true;
    try {
      var data = await api(
        "/chat/api/conversations/" + encodeURIComponent(state.shareConversationId) + "/share"
      );
      renderShareState(data.share || null);
    } catch (err) {
      if (err && (err.status === 401 || err.code === "login_required")) {
        closeShare();
        openAuth("login", "Sign in to share a chat thread.");
      } else if (el.shareError) {
        el.shareError.textContent = (err && err.message) || "Could not open sharing.";
        el.shareError.hidden = false;
      }
    } finally {
      if (el.shareSubmit) el.shareSubmit.disabled = false;
    }
  }

  async function submitShare(event) {
    event.preventDefault();
    if (!state.shareConversationId || !el.shareForm) return;
    if (el.shareError) el.shareError.hidden = true;
    if (el.shareSubmit) el.shareSubmit.disabled = true;
    var email = el.shareEmail ? el.shareEmail.value.trim() : "";
    try {
      var data = await api(
        "/chat/api/conversations/" + encodeURIComponent(state.shareConversationId) + "/share",
        {
          method: "POST",
          body: JSON.stringify({ recipient_email: email || null })
        }
      );
      renderShareState(data.share);
      toast("Share link ready");
    } catch (err) {
      if (err && (err.status === 401 || err.code === "login_required")) {
        closeShare();
        openAuth("login", "Sign in to share a chat thread.");
      } else if (el.shareError) {
        el.shareError.textContent = (err && err.message) || "Could not share this chat.";
        el.shareError.hidden = false;
      }
    } finally {
      if (el.shareSubmit) el.shareSubmit.disabled = false;
    }
  }

  async function regenerateShare() {
    if (!state.shareConversationId) return;
    if (el.shareError) el.shareError.hidden = true;
    if (el.shareRegenerate) el.shareRegenerate.disabled = true;
    var email = el.shareEmail ? el.shareEmail.value.trim() : "";
    try {
      var data = await api(
        "/chat/api/conversations/" + encodeURIComponent(state.shareConversationId) + "/share",
        {
          method: "POST",
          body: JSON.stringify({ recipient_email: email || null, rotate: true })
        }
      );
      renderShareState(data.share);
      toast("New share link generated; the previous link was revoked.");
    } catch (err) {
      if (el.shareError) {
        el.shareError.textContent = (err && err.message) || "Could not regenerate the link.";
        el.shareError.hidden = false;
      }
    } finally {
      if (el.shareRegenerate) el.shareRegenerate.disabled = false;
    }
  }

  async function revokeShare() {
    if (!state.shareConversationId) return;
    if (el.shareError) el.shareError.hidden = true;
    if (el.shareRevoke) el.shareRevoke.disabled = true;
    try {
      await api(
        "/chat/api/conversations/" + encodeURIComponent(state.shareConversationId) + "/share",
        { method: "DELETE" }
      );
      renderShareState(null);
      toast("Share link revoked.");
    } catch (err) {
      if (el.shareError) {
        el.shareError.textContent = (err && err.message) || "Could not revoke the link.";
        el.shareError.hidden = false;
      }
    } finally {
      if (el.shareRevoke) el.shareRevoke.disabled = false;
    }
  }

  function copyShareLink() {
    if (!el.shareUrl) return;
    var url = el.shareUrl.value || "";
    if (!url) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(function () {
        toast("Share link copied");
      }, function () {
        copyTextFallback(url);
        toast("Share link copied");
      });
    } else {
      copyTextFallback(url);
      toast("Share link copied");
    }
  }

  async function bootstrap() {
    try {
      var data = await api("/chat/api/bootstrap");
      state.user = data.user;
      state.allowance = data.allowance;
      state.network = data.network;
      state.ragEnabled = data.rag_enabled !== false;
      applyGoogleAuth(data.google_auth_enabled);
      if (el.ragToggle) el.ragToggle.hidden = !state.ragEnabled;
      if (el.pdfUploadBtn) el.pdfUploadBtn.hidden = !state.ragEnabled;
    } catch (err) {
      state.network = null;
      applyGoogleAuth(false);
    }
    renderNetwork();
    renderAccount();
    renderAllowance();
    if (state.sharedToken) {
      await loadSharedView(state.sharedToken);
      return;
    }
    await loadVoiceStatus();
    await loadConversations();
    if (!state.activeId) renderEmpty();
    updateShareButton();
  }

  /* ---------------------------------------------------------------- wiring */

  function copyTextFallback(text) {
    var helper = document.createElement("textarea");
    helper.className = "copy-helper";
    helper.value = text;
    helper.setAttribute("readonly", "");
    document.body.appendChild(helper);
    helper.select();
    try {
      document.execCommand("copy");
    } catch (err) {
      /* clipboard unavailable */
    }
    helper.remove();
  }

  el.inner.addEventListener("click", function (event) {
    var button = event.target && event.target.closest
      ? event.target.closest(".code-copy")
      : null;
    if (!button) return;
    var block = button.closest(".code-block");
    var code = block
      ? (block.querySelector("pre.code-code code") || block.querySelector("pre code"))
      : null;
    if (!code) return;
    var text = code.textContent || "";
    var reset = function () {
      button.textContent = "Copied";
      window.setTimeout(function () {
        button.textContent = "Copy";
      }, 1600);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        toast("Code copied");
        reset();
      }, function () {
        copyTextFallback(text);
        toast("Code copied");
        reset();
      });
    } else {
      copyTextFallback(text);
      toast("Code copied");
      reset();
    }
  });

  if (el.stop) el.stop.addEventListener("click", stopGeneration);

  if (el.memoryOpen) el.memoryOpen.addEventListener("click", openMemory);
  if (el.memoryClose) el.memoryClose.addEventListener("click", closeMemory);
  if (el.memoryModal) {
    el.memoryModal.addEventListener("click", function (event) {
      if (event.target === el.memoryModal) closeMemory();
    });
  }
  if (el.memoryForm) el.memoryForm.addEventListener("submit", submitMemory);
  if (el.memorySignin) {
    el.memorySignin.addEventListener("click", function () {
      closeMemory();
      openAuth("login", "Sign in to use persistent memory.");
    });
  }

  var WEB_MODES = ["off", "on"];
  var WEB_LABELS = { on: "Web: On", off: "Web: Off" };
  var WEB_TITLES = {
    on: "Web search: On — always search the web",
    off: "Web search: Off — never search the web"
  };

  function applyWebMode(mode) {
    if (WEB_MODES.indexOf(mode) === -1) mode = "off";
    state.webMode = mode;
    if (el.webToggleLabel) el.webToggleLabel.textContent = WEB_LABELS[mode];
    if (el.webToggle) {
      el.webToggle.classList.toggle("is-on", mode === "on");
      el.webToggle.classList.toggle("is-off", mode === "off");
      el.webToggle.setAttribute("aria-pressed", mode === "on" ? "true" : "false");
      el.webToggle.title = WEB_TITLES[mode];
    }
  }

  if (el.webToggle) {
    el.webToggle.addEventListener("click", function () {
      applyWebMode(state.webMode === "on" ? "off" : "on");
    });
  }
  applyWebMode("off");

  var RAG_MODES = ["off", "on"];
  var RAG_LABELS = { on: "Docs: On", off: "Docs: Off" };
  var RAG_TITLES = {
    on: "PDF knowledge base: On — always ground answers in your documents",
    off: "PDF knowledge base: Off — never use your documents"
  };

  function applyRagMode(mode) {
    if (RAG_MODES.indexOf(mode) === -1) mode = "off";
    state.ragMode = mode;
    if (el.ragToggleLabel) el.ragToggleLabel.textContent = RAG_LABELS[mode];
    if (el.ragToggle) {
      el.ragToggle.classList.toggle("is-on", mode === "on");
      el.ragToggle.classList.toggle("is-off", mode === "off");
      el.ragToggle.setAttribute("aria-pressed", mode === "on" ? "true" : "false");
      el.ragToggle.title = RAG_TITLES[mode];
    }
  }

  if (el.ragToggle) {
    el.ragToggle.addEventListener("click", function () {
      applyRagMode(state.ragMode === "on" ? "off" : "on");
    });
  }
  applyRagMode("off");

  async function uploadPdfFile(file) {
    if (!file) return;
    if (!state.user) {
      if (el.pdfUploadInput) el.pdfUploadInput.value = "";
      openAuth("login", "Sign in to upload PDFs to your private knowledge base.");
      return;
    }
    if (!/\.pdf$/i.test(file.name || "")) {
      if (el.pdfUploadInput) el.pdfUploadInput.value = "";
      toast("Choose a PDF file (.pdf)");
      return;
    }
    if (state.uploadingPdf) return;
    state.uploadingPdf = true;
    if (el.pdfUploadBtn) el.pdfUploadBtn.disabled = true;
    if (el.pdfUploadLabel) el.pdfUploadLabel.textContent = "Uploading…";
    var form = new FormData();
    form.append("file", file, file.name);
    try {
      var response = await fetch("/chat/api/rag/documents", {
        method: "POST",
        credentials: "same-origin",
        body: form
      });
      var data = null;
      try { data = await response.json(); } catch (err) { data = null; }
      if (response.status === 401) {
        openAuth("login", "Sign in to upload PDFs to your private knowledge base.");
        return;
      }
      if (!response.ok) {
        throw new Error((data && data.error && data.error.message) || "PDF upload failed.");
      }
      var doc = data.document || {};
      toast(
        "Indexed " + (doc.title || file.name) + " · " +
        (doc.page_count || 0) + (doc.page_count === 1 ? " page" : " pages") + " · " +
        (doc.chunk_count || 0) + " chunks"
      );
    } catch (err) {
      toast(err.message || "PDF upload failed.");
    } finally {
      state.uploadingPdf = false;
      if (el.pdfUploadBtn) el.pdfUploadBtn.disabled = false;
      if (el.pdfUploadLabel) el.pdfUploadLabel.textContent = "Upload PDF";
      if (el.pdfUploadInput) el.pdfUploadInput.value = "";
    }
  }

  if (el.pdfUploadBtn && el.pdfUploadInput) {
    el.pdfUploadBtn.addEventListener("click", function () {
      if (!state.user) {
        openAuth("login", "Sign in to upload PDFs to your private knowledge base.");
        return;
      }
      el.pdfUploadInput.click();
    });
    el.pdfUploadInput.addEventListener("change", function () {
      var files = el.pdfUploadInput.files;
      if (files && files.length) uploadPdfFile(files[0]);
    });
  }

  /* --------------------------------------------------------------- voice */

  var TTS_CACHE_LIMIT = 12;

  function applyVoiceOutputMode(enabled) {
    state.voiceAutoSpeak = !!enabled;
    if (el.voiceOutputLabel) {
      el.voiceOutputLabel.textContent = state.voiceAutoSpeak ? "Speak: On" : "Speak: Off";
    }
    if (el.voiceOutputToggle) {
      el.voiceOutputToggle.classList.toggle("is-on", state.voiceAutoSpeak);
      el.voiceOutputToggle.setAttribute("aria-pressed", String(state.voiceAutoSpeak));
      el.voiceOutputToggle.title = state.voiceAutoSpeak
        ? "Assistant replies will be spoken aloud"
        : "Speak assistant replies (voice messages always speak their reply)";
    }
    if (!state.voiceAutoSpeak) stopSpeaking();
  }

  function formatClock(ms) {
    var total = Math.max(0, Math.floor(ms / 1000));
    var minutes = Math.floor(total / 60);
    var seconds = total % 60;
    return minutes + ":" + (seconds < 10 ? "0" : "") + seconds;
  }

  function hideVoiceStage() {
    state.voiceStage = "idle";
    if (state.voiceStageTimer) {
      window.clearTimeout(state.voiceStageTimer);
      state.voiceStageTimer = null;
    }
    if (el.app) {
      el.app.classList.remove("is-voice-active");
      el.app.removeAttribute("data-voice-stage");
    }
    if (el.voiceStage) {
      el.voiceStage.hidden = true;
      el.voiceStage.removeAttribute("data-stage");
    }
  }

  function updateRecordingClock() {
    if (!el.voiceTimer) return;
    if (!state.recordingStartedAt) {
      el.voiceTimer.textContent = "0:00";
      return;
    }
    el.voiceTimer.textContent = formatClock(Date.now() - state.recordingStartedAt);
  }

  function setVoiceStage(stage, options) {
    var opts = options || {};
    if (state.voiceStageTimer) {
      window.clearTimeout(state.voiceStageTimer);
      state.voiceStageTimer = null;
    }
    if (!stage || stage === "idle") {
      hideVoiceStage();
      return;
    }
    state.voiceStage = stage;
    if (!el.voiceStage) return;
    el.voiceStage.hidden = false;
    el.voiceStage.setAttribute("data-stage", stage);
    if (el.app) {
      el.app.classList.add("is-voice-active");
      el.app.setAttribute("data-voice-stage", stage);
    }
    var defaults = {
      listening: ["Listening…", "Speak now — tap Stop & send when you're done."],
      transcribing: ["Transcribing…", "Turning your voice into text."],
      thinking: ["Thinking…", "RACoN is preparing your reply — it will speak automatically."],
      preparing: ["Preparing voice…", "Generating the reply audio once; replays reuse the cached audio."],
      speaking: ["Speaking reply…", "Tap Stop voice to pause."],
      error: ["Voice unavailable", "Check microphone access and try again."]
    };
    var copy = defaults[stage] || defaults.thinking;
    if (el.voiceStageTitle) el.voiceStageTitle.textContent = opts.title || copy[0];
    if (el.voiceStageDetail) el.voiceStageDetail.textContent = opts.detail || copy[1];
    if (el.voiceTimer) {
      el.voiceTimer.hidden = stage !== "listening";
      if (stage === "listening") updateRecordingClock();
    }
    var showAction =
      stage === "listening" || stage === "speaking" || stage === "preparing" || stage === "error";
    if (el.voiceStopBtn) {
      el.voiceStopBtn.hidden = !showAction;
      el.voiceStopBtn.disabled = false;
      el.voiceStopBtn.textContent =
        stage === "listening" ? "Stop & send" :
        stage === "speaking" || stage === "preparing" ? "Stop voice" :
        stage === "error" ? "Try again" : "";
    }
    if (el.voiceCancelBtn) {
      el.voiceCancelBtn.hidden = !(stage === "listening" || stage === "error");
      el.voiceCancelBtn.disabled = false;
      el.voiceCancelBtn.textContent = stage === "error" ? "Dismiss" : "Cancel";
    }
    if (stage === "error") {
      state.voiceStageTimer = window.setTimeout(function () {
        if (state.voiceStage === "error") hideVoiceStage();
      }, 9000);
    }
  }

  function stopSpeaking(options) {
    var opts = options || {};
    state.speakingToken += 1;
    if (state.speakingAbort) {
      try { state.speakingAbort.abort(); } catch (err) { /* ignore */ }
      state.speakingAbort = null;
    }
    if (state.speakingAudio) {
      try {
        state.speakingAudio.pause();
        state.speakingAudio.currentTime = 0;
      } catch (err) { /* ignore */ }
      state.speakingAudio = null;
    }
    state.speakingUrl = "";
    state.speakingStatus = "idle";
    state.speakingText = "";
    if (window.speechSynthesis) {
      try { window.speechSynthesis.cancel(); } catch (err) { /* ignore */ }
    }
    updateSpeakButtons();
    if (!opts.keepStage && (state.voiceStage === "speaking" || state.voiceStage === "preparing")) {
      hideVoiceStage();
    }
  }

  function speechTextFromMarkdown(markdown) {
    var text = String(markdown || "");
    text = text.replace(/```[\s\S]*?```/g, " ");
    text = text.replace(/`([^`]+)`/g, "$1");
    text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
    text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    text = text.replace(/[`*_#>~]+/g, " ");
    text = text.replace(/\s+/g, " ").trim();
    return text.slice(0, 3500);
  }

  function rememberTts(key, entry) {
    if (!key || !entry) return;
    var existing = state.ttsCache.get(key);
    if (existing) {
      state.ttsCache.delete(key);
      if (existing.url && existing.url !== entry.url && existing.url !== state.speakingUrl) {
        try { URL.revokeObjectURL(existing.url); } catch (err) { /* ignore */ }
      }
    }
    state.ttsCache.set(key, entry);
    while (state.ttsCache.size > TTS_CACHE_LIMIT) {
      var oldestKey = state.ttsCache.keys().next().value;
      var oldest = state.ttsCache.get(oldestKey);
      if (oldest && oldest.url && oldest.url === state.speakingUrl) {
        state.ttsCache.delete(oldestKey);
        state.ttsCache.set(oldestKey, oldest);
        continue;
      }
      if (oldest && oldest.url) {
        try { URL.revokeObjectURL(oldest.url); } catch (err) { /* ignore */ }
      }
      state.ttsCache.delete(oldestKey);
    }
    updateSpeakButtons();
  }

  function clearTtsCache() {
    state.ttsCache.forEach(function (entry) {
      if (entry && entry.url) {
        try { URL.revokeObjectURL(entry.url); } catch (err) { /* ignore */ }
      }
    });
    state.ttsCache.clear();
    state.ttsPending.clear();
    updateSpeakButtons();
  }

  function syncSpeakButton(button) {
    if (!button) return;
    var raw = typeof button.__voiceRawText === "function" ? button.__voiceRawText() : "";
    var text = speechTextFromMarkdown(raw);
    var active = !!text && text === state.speakingText && state.speakingStatus !== "idle";
    var cached = !!text && state.ttsCache.has(text);
    var label = "Speak";
    if (active) {
      label = state.speakingStatus === "loading" ? "Preparing…" : "Stop";
    } else if (cached) {
      label = "Replay";
    }
    button.textContent = label;
    button.disabled = !text;
    button.classList.toggle("is-speaking", active && state.speakingStatus === "playing");
    button.classList.toggle("is-loading", active && state.speakingStatus === "loading");
    button.setAttribute("aria-pressed", String(active && state.speakingStatus === "playing"));
    button.title = active
      ? (state.speakingStatus === "loading" ? "Preparing voice…" : "Stop reading aloud")
      : cached
        ? "Replay cached audio (no new speech synthesis)"
        : "Read this answer aloud";
  }

  function updateSpeakButtons() {
    var buttons = document.querySelectorAll(".voice-speak-btn");
    for (var i = 0; i < buttons.length; i += 1) {
      syncSpeakButton(buttons[i]);
    }
  }

  function createSpeakButton(rawTextProvider) {
    var speak = make("button", "copy-btn voice-speak-btn", "Speak");
    speak.type = "button";
    speak.title = "Read this answer aloud";
    speak.__voiceRawText = rawTextProvider;
    speak.addEventListener("click", function () {
      var raw = typeof rawTextProvider === "function" ? rawTextProvider() : rawTextProvider;
      speakText(raw, { manual: true });
    });
    syncSpeakButton(speak);
    return speak;
  }

  function browserSpeak(text, options) {
    var opts = options || {};
    if (!window.speechSynthesis || typeof window.SpeechSynthesisUtterance === "undefined") {
      if (state.speakingText === text) {
        state.speakingText = "";
        state.speakingStatus = "idle";
      }
      updateSpeakButtons();
      setVoiceStage("error", {
        title: "Voice output unavailable",
        detail: "This browser does not support built-in speech playback."
      });
      toast("Voice output is not available on this device.");
      return;
    }
    var token = opts.token != null ? opts.token : state.speakingToken;
    try {
      window.speechSynthesis.cancel();
      state.speakingText = text;
      state.speakingStatus = "playing";
      state.speakingAudio = null;
      state.speakingUrl = "";
      setVoiceStage("speaking", {
        title: "Speaking reply…",
        detail: "Using your browser's built-in voice."
      });
      updateSpeakButtons();
      var utterance = new window.SpeechSynthesisUtterance(text);
      utterance.lang = "en-US";
      var finish = function () {
        if (token !== state.speakingToken) return;
        state.speakingStatus = "idle";
        state.speakingText = "";
        updateSpeakButtons();
        if (state.voiceStage === "speaking") hideVoiceStage();
      };
      utterance.addEventListener("end", finish);
      utterance.addEventListener("error", finish);
      window.speechSynthesis.speak(utterance);
      if (opts.notice) toast("Using browser voice (server TTS unavailable)");
    } catch (err) {
      if (token === state.speakingToken) {
        state.speakingText = "";
        state.speakingStatus = "idle";
        updateSpeakButtons();
        hideVoiceStage();
      }
      toast("Could not speak that answer.");
    }
  }

  async function playAudioEntry(entry, text, token) {
    if (token !== state.speakingToken) return;
    if (!entry || !entry.url) return;
    var audio = new Audio(entry.url);
    state.speakingAudio = audio;
    state.speakingUrl = entry.url;
    state.speakingStatus = "playing";
    state.speakingText = text;
    setVoiceStage("speaking", {
      detail: "Tap Stop voice to pause. This audio is cached for replay."
    });
    updateSpeakButtons();
    var finish = function () {
      if (token !== state.speakingToken) return;
      state.speakingAudio = null;
      state.speakingUrl = "";
      state.speakingStatus = "idle";
      state.speakingText = "";
      updateSpeakButtons();
      if (state.voiceStage === "speaking") hideVoiceStage();
    };
    audio.addEventListener("ended", finish);
    audio.addEventListener("error", function () {
      if (token !== state.speakingToken) return;
      toast("Could not play the voice audio.");
      finish();
    });
    try {
      await audio.play();
    } catch (err) {
      if (token !== state.speakingToken) return;
      toast("Tap Speak again to allow audio playback.");
      finish();
    }
  }

  async function fetchTtsAudio(text, signal) {
    var response = await fetch("/chat/api/voice/speak", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: text }),
      signal: signal
    });
    if (response.ok) {
      var blob = await response.blob();
      return {
        kind: "audio",
        url: URL.createObjectURL(blob),
        source: response.headers.get("X-RACoN-Voice-Source") || "",
        cache: response.headers.get("X-RACoN-Voice-Cache") || ""
      };
    }
    var data = null;
    try { data = await response.json(); } catch (err) { data = null; }
    var error = new Error((data && data.error && data.error.message) || "Voice playback failed.");
    error.status = response.status;
    throw error;
  }

  async function speakText(rawText, options) {
    var text = speechTextFromMarkdown(rawText);
    if (!text) return;
    var opts = options || {};
    if (state.speakingText === text) {
      if (state.speakingStatus === "playing" || state.speakingStatus === "loading") {
        if (opts.manual) stopSpeaking();
        return;
      }
    }
    stopSpeaking({ keepStage: true });
    var token = state.speakingToken;
    state.speakingText = text;
    var cached = state.ttsCache.get(text);
    if (cached) {
      state.ttsCache.delete(text);
      state.ttsCache.set(text, cached);
      if (cached.kind === "browser") {
        browserSpeak(text, { token: token });
      } else {
        await playAudioEntry(cached, text, token);
      }
      updateSpeakButtons();
      return;
    }
    state.speakingStatus = "loading";
    setVoiceStage("preparing");
    updateSpeakButtons();
    var controller = new AbortController();
    state.speakingAbort = controller;
    var promise = state.ttsPending.get(text);
    if (!promise) {
      promise = fetchTtsAudio(text, controller.signal);
      state.ttsPending.set(text, promise);
      promise.then(
        function (entry) { state.ttsPending.delete(text); return entry; },
        function () { state.ttsPending.delete(text); }
      );
    }
    try {
      var entry = await promise;
      if (token !== state.speakingToken) {
        if (entry && entry.kind === "audio") {
          var known = state.ttsCache.get(text);
          if (!known) rememberTts(text, entry);
          else if (entry.url && entry.url !== known.url) {
            try { URL.revokeObjectURL(entry.url); } catch (err) { /* ignore */ }
          }
        }
        return;
      }
      state.speakingAbort = null;
      rememberTts(text, entry);
      if (entry.kind === "browser") {
        browserSpeak(text, { token: token });
        return;
      }
      await playAudioEntry(entry, text, token);
    } catch (err) {
      if (token !== state.speakingToken) return;
      state.speakingAbort = null;
      if (err && err.name === "AbortError") return;
      if (state.voiceBrowserFallback) {
        rememberTts(text, { kind: "browser", text: text });
        browserSpeak(text, { token: token, notice: true });
        return;
      }
      state.speakingText = "";
      state.speakingStatus = "idle";
      updateSpeakButtons();
      setVoiceStage("error", {
        title: "Voice playback failed",
        detail: err.message || "Try again in a moment."
      });
      toast(err.message || "Voice playback failed.");
    }
  }

  function refreshComposerButtons() {
    var allowanceOut = !!(state.allowance && state.allowance.remaining === 0 && !state.user);
    if (el.send) {
      el.send.disabled = state.sending || state.recording || state.transcribing || allowanceOut;
    }
    if (el.voiceInputBtn) {
      el.voiceInputBtn.disabled =
        state.transcribing || state.startingRecording || (state.sending && !state.recording);
    }
  }

  function setVoiceButton(recording, busy) {
    if (!el.voiceInputBtn) return;
    el.voiceInputBtn.classList.toggle("is-recording", !!recording);
    el.voiceInputBtn.setAttribute(
      "aria-label",
      recording ? "Stop voice recording and send" : "Record voice message"
    );
    el.voiceInputBtn.title = busy
      ? "Transcribing…"
      : recording ? "Stop recording and send" : "Record voice message";
    el.voiceInputBtn.setAttribute("aria-pressed", String(!!recording));
    if (busy) el.voiceInputBtn.disabled = true;
    refreshComposerButtons();
  }

  function stopVoiceTracks() {
    if (state.voiceStream) {
      try {
        state.voiceStream.getTracks().forEach(function (track) { track.stop(); });
      } catch (err) { /* ignore */ }
      state.voiceStream = null;
    }
  }

  function clearRecordingTiming() {
    if (state.recordingTimer) {
      window.clearTimeout(state.recordingTimer);
      state.recordingTimer = null;
    }
    if (state.recordingTick) {
      window.clearInterval(state.recordingTick);
      state.recordingTick = null;
    }
  }

  function pickRecorderMime() {
    if (!window.MediaRecorder || typeof window.MediaRecorder.isTypeSupported !== "function") {
      return "";
    }
    var candidates = [
      "audio/webm;codecs=opus",
      "audio/webm",
      "audio/ogg;codecs=opus",
      "audio/mp4"
    ];
    for (var i = 0; i < candidates.length; i += 1) {
      if (window.MediaRecorder.isTypeSupported(candidates[i])) return candidates[i];
    }
    return "";
  }

  async function transcribeVoiceBlob(blob) {
    state.transcribing = true;
    setVoiceButton(false, true);
    setVoiceStage("transcribing");
    var ext = "webm";
    if (/ogg/i.test(blob.type || "")) ext = "ogg";
    else if (/mp4|m4a/i.test(blob.type || "")) ext = "m4a";
    else if (/wav/i.test(blob.type || "")) ext = "wav";
    var form = new FormData();
    form.append("audio", blob, "voice-input." + ext);
    try {
      var response = await fetch("/chat/api/voice/transcribe", {
        method: "POST",
        credentials: "same-origin",
        body: form
      });
      var data = null;
      try { data = await response.json(); } catch (err) { data = null; }
      if (!response.ok) {
        throw new Error((data && data.error && data.error.message) || "Voice transcription failed.");
      }
      var text = String((data && data.text) || "").trim();
      if (!text) {
        toast("No speech detected. Try recording again.");
        setVoiceStage("error", {
          title: "No speech detected",
          detail: "Tap Try again and speak a little longer."
        });
        return;
      }
      el.input.value = text;
      autoGrow();
      toast("Heard: " + text.slice(0, 80));
      state.transcribing = false;
      setVoiceButton(false, state.sending);
      setVoiceStage("thinking");
      send({ voiceTurn: true });
    } catch (err) {
      toast(err.message || "Voice transcription failed.");
      setVoiceStage("error", {
        title: "Could not transcribe",
        detail: err.message || "Try recording again."
      });
    } finally {
      state.transcribing = false;
      setVoiceButton(false, state.sending);
    }
  }

  async function startVoiceRecording() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
      setVoiceStage("error", {
        title: "Recording not supported",
        detail: "This browser does not support microphone recording."
      });
      toast("Voice recording is not supported in this browser.");
      return;
    }
    if (state.transcribing || state.recording || state.startingRecording) return;
    state.startingRecording = true;
    refreshComposerButtons();
    stopSpeaking({ keepStage: true });
    setVoiceStage("listening", {
      title: "Starting microphone…",
      detail: "Allow microphone access if your browser asks."
    });
    if (el.voiceStopBtn) el.voiceStopBtn.disabled = true;
    if (el.voiceCancelBtn) el.voiceCancelBtn.disabled = true;
    try {
      var stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1
        }
      });
      state.startingRecording = false;
      state.voiceStream = stream;
      state.recordedChunks = [];
      state.cancelRecording = false;
      var mime = pickRecorderMime();
      var recorder = mime
        ? new window.MediaRecorder(stream, { mimeType: mime })
        : new window.MediaRecorder(stream);
      state.mediaRecorder = recorder;
      recorder.addEventListener("dataavailable", function (event) {
        if (event.data && event.data.size > 0) state.recordedChunks.push(event.data);
      });
      recorder.addEventListener("stop", function () {
        var chunks = state.recordedChunks.slice();
        var type = recorder.mimeType || mime || "audio/webm";
        state.recordedChunks = [];
        state.mediaRecorder = null;
        state.recording = false;
        state.recordingStartedAt = 0;
        clearRecordingTiming();
        stopVoiceTracks();
        setVoiceButton(false, state.sending);
        if (state.cancelRecording) {
          state.cancelRecording = false;
          setVoiceStage("idle");
          return;
        }
        if (chunks.length) {
          transcribeVoiceBlob(new Blob(chunks, { type: type }));
        } else {
          setVoiceStage("error", {
            title: "Nothing recorded",
            detail: "Tap Try again and speak a little longer."
          });
        }
      });
      recorder.start();
      state.recording = true;
      state.recordingStartedAt = Date.now();
      setVoiceButton(true, false);
      setVoiceStage("listening");
      updateRecordingClock();
      state.recordingTick = window.setInterval(updateRecordingClock, 250);
      state.recordingTimer = window.setTimeout(function () {
        if (state.mediaRecorder && state.recording) {
          try { state.mediaRecorder.stop(); } catch (err) { /* ignore */ }
        }
      }, 60000);
    } catch (err) {
      state.startingRecording = false;
      stopVoiceTracks();
      state.recording = false;
      state.recordingStartedAt = 0;
      clearRecordingTiming();
      setVoiceButton(false, state.sending);
      var message =
        err && err.name === "NotAllowedError"
          ? "Microphone permission was blocked. Allow access in your browser settings."
          : err && err.name === "NotFoundError"
            ? "No microphone was found on this device."
            : "Could not start the microphone. Check permission and try again.";
      setVoiceStage("error", { title: "Microphone unavailable", detail: message });
      toast(message);
    }
  }

  function stopVoiceRecording() {
    if (state.mediaRecorder && state.recording) {
      state.recordingStartedAt = 0;
      clearRecordingTiming();
      try { state.mediaRecorder.stop(); } catch (err) { /* ignore */ }
    }
  }

  function cancelVoiceRecording() {
    state.cancelRecording = true;
    state.recordingStartedAt = 0;
    clearRecordingTiming();
    if (state.mediaRecorder && state.recording) {
      try { state.mediaRecorder.stop(); } catch (err) { /* ignore */ }
    } else {
      state.recording = false;
      state.recordedChunks = [];
      stopVoiceTracks();
      state.cancelRecording = false;
      setVoiceButton(false, state.sending);
      setVoiceStage("idle");
    }
  }

  async function loadVoiceStatus() {
    try {
      var data = await api("/chat/api/voice/status");
      state.voiceEnabled = data.enabled !== false;
      state.voiceBrowserFallback = data.browser_fallback !== false;
    } catch (err) {
      state.voiceEnabled = true;
    }
    if (el.voiceInputBtn) el.voiceInputBtn.hidden = !state.voiceEnabled;
    if (el.voiceOutputToggle) el.voiceOutputToggle.hidden = !state.voiceEnabled;
  }

  if (el.voiceInputBtn) {
    el.voiceInputBtn.addEventListener("click", function () {
      if (state.recording) stopVoiceRecording();
      else startVoiceRecording();
    });
  }
  if (el.voiceStopBtn) {
    el.voiceStopBtn.addEventListener("click", function () {
      if (state.voiceStage === "listening") stopVoiceRecording();
      else if (state.voiceStage === "speaking" || state.voiceStage === "preparing") stopSpeaking();
      else if (state.voiceStage === "error") startVoiceRecording();
    });
  }
  if (el.voiceCancelBtn) {
    el.voiceCancelBtn.addEventListener("click", function () {
      if (state.voiceStage === "listening") cancelVoiceRecording();
      else if (state.voiceStage === "error") setVoiceStage("idle");
    });
  }
  if (el.voiceOutputToggle) {
    el.voiceOutputToggle.addEventListener("click", function () {
      applyVoiceOutputMode(!state.voiceAutoSpeak);
    });
  }
  applyVoiceOutputMode(false);
  window.addEventListener("beforeunload", function () {
    clearRecordingTiming();
    stopVoiceTracks();
    stopSpeaking();
    clearTtsCache();
  });

  el.newChat.addEventListener("click", function () {
    if (state.sharedView) {
      loadOwnChats();
      return;
    }
    startNewChat();
    closeDrawer();
  });
  if (el.shareChat) el.shareChat.addEventListener("click", openShare);
  if (el.shareClose) el.shareClose.addEventListener("click", closeShare);
  if (el.shareModal) {
    el.shareModal.addEventListener("click", function (event) {
      if (event.target === el.shareModal) closeShare();
    });
  }
  if (el.shareForm) el.shareForm.addEventListener("submit", submitShare);
  if (el.shareCopy) el.shareCopy.addEventListener("click", copyShareLink);
  if (el.shareRegenerate) el.shareRegenerate.addEventListener("click", regenerateShare);
  if (el.shareRevoke) el.shareRevoke.addEventListener("click", revokeShare);
  if (el.sharedCopyBtn) el.sharedCopyBtn.addEventListener("click", copySharedThread);
  el.sidebarOpen.addEventListener("click", toggleSidebar);
  el.sidebarClose.addEventListener("click", closeDrawer);
  el.scrim.addEventListener("click", closeDrawer);
  el.send.addEventListener("click", function () {
    send();
  });

  el.input.addEventListener("input", autoGrow);
  el.input.addEventListener("keydown", function (event) {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send();
    }
  });

  el.messages.addEventListener("scroll", function () {
    el.scrollBottom.hidden = nearBottom();
  });
  el.scrollBottom.addEventListener("click", function () {
    scrollToBottom(true);
  });

  el.tabLogin.addEventListener("click", function () {
    setAuthMode("login");
  });
  el.tabSignup.addEventListener("click", function () {
    setAuthMode("signup");
  });
  el.authClose.addEventListener("click", closeAuth);
  el.authForm.addEventListener("submit", submitAuth);
  el.modal.addEventListener("click", function (event) {
    if (event.target === el.modal) closeAuth();
  });

  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape") {
      if (!el.modal.hidden) closeAuth();
      if (el.memoryModal && !el.memoryModal.hidden) closeMemory();
      if (el.shareModal && !el.shareModal.hidden) closeShare();
      closeDrawer();
    }
  });

  var resizeTimer = null;
  window.addEventListener("resize", function () {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(syncSidebarAttributes, 120);
  });

  window.setInterval(refreshNetwork, 1500);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) refreshNetwork();
  });
  window.addEventListener("focus", refreshNetwork);

  syncSidebarAttributes();
  state.sharedToken = sharedTokenFromLocation();
  state.sharedView = Boolean(state.sharedToken);
  handleAuthErrorFromUrl();
  bootstrap();
})();
