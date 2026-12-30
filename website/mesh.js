(function () {
  var root = document.getElementById("mesh-planner");
  if (!root) return;

  var layersInput = document.getElementById("mp-layers");
  var layerSizeInput = document.getElementById("mp-layer-size");
  var headInput = document.getElementById("mp-head");
  var worker1Input = document.getElementById("mp-worker1");
  var worker2Input = document.getElementById("mp-worker2");
  var bar = document.getElementById("mp-bar");
  var legend = document.getElementById("mp-legend");
  var stats = document.getElementById("mp-stats");
  var flags = document.getElementById("mp-flags");
  var status = document.getElementById("mp-status");

  var colors = ["#4da6ff", "#31cdb6", "#e2a84f"];
  var names = ["Head PC", "Worker 1", "Worker 2"];
  var inputIds = ["head", "worker1", "worker2"];

  function numberValue(input, fallback) {
    var value = Number(input && input.value);
    return Number.isFinite(value) ? Math.max(0, value) : fallback;
  }

  function formatNum(value) {
    return Number(value).toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1");
  }

  function allocate(total, caps, order) {
    var capSum = order.reduce(function (sum, name) { return sum + caps[name]; }, 0);
    if (capSum < total) return null;
    if (capSum === 0) return {};
    var ideal = {};
    order.forEach(function (name) {
      ideal[name] = (total * caps[name]) / capSum;
    });
    var counts = {};
    order.forEach(function (name) {
      counts[name] = Math.min(caps[name], Math.floor(ideal[name]));
    });
    var remaining = total - order.reduce(function (sum, name) { return sum + counts[name]; }, 0);
    var byFraction = order.slice().sort(function (a, b) {
      var fa = ideal[a] - Math.floor(ideal[a]);
      var fb = ideal[b] - Math.floor(ideal[b]);
      if (fb !== fa) return fb - fa;
      return order.indexOf(a) - order.indexOf(b);
    });
    var index = 0;
    while (remaining > 0 && byFraction.length) {
      var name = byFraction[index % byFraction.length];
      if (counts[name] < caps[name]) {
        counts[name] += 1;
        remaining -= 1;
      }
      index += 1;
      if (index > byFraction.length * (total + 1)) break;
    }
    return counts;
  }

  function plan() {
    var total = Math.max(1, Math.floor(numberValue(layersInput, 64)));
    var layerSize = Math.max(1, numberValue(layerSizeInput, 450));
    var memoryMb = [
      numberValue(headInput, 16) * 1024,
      numberValue(worker1Input, 24) * 1024,
      numberValue(worker2Input, 12) * 1024
    ];
    var caps = memoryMb.map(function (mb) {
      return Math.min(total, Math.floor((mb * 0.7) / layerSize));
    });
    var active = [0];
    if (caps[1] >= 2) active.push(1);
    if (caps[2] >= 2) active.push(2);
    var activeNames = active.map(function (index) { return inputIds[index]; });
    var activeCaps = {};
    active.forEach(function (index) { activeCaps[inputIds[index]] = caps[index]; });
    var counts = allocate(total, activeCaps, activeNames);
    var dropped = [];
    if (caps[1] === 1) dropped.push("Worker 1");
    if (caps[2] === 1) dropped.push("Worker 2");
    if (layerSize > 0 && memoryMb[1] > 0 && caps[1] === 0) dropped.push("Worker 1");
    if (layerSize > 0 && memoryMb[2] > 0 && caps[2] === 0) dropped.push("Worker 2");

    if (!counts) {
      var capacity = caps[0] + (caps[1] >= 2 ? caps[1] : 0) + (caps[2] >= 2 ? caps[2] : 0);
      status.textContent = "needs more memory";
      status.className = "mesh-planner__status mono is-over";
      bar.innerHTML = "";
      legend.innerHTML = "";
      stats.innerHTML = "";
      flags.textContent = "Add more memory or reduce layers / layer size";
      var warning = document.createElement("p");
      warning.className = "mesh-output-warning";
      warning.textContent = "Selected devices can hold " + capacity + " of " + total + " layers (planner budget: 70% of usable memory). Add a worker or lower layer size.";
      legend.appendChild(warning);
      return;
    }

    // Drop workers that received fewer than 2 layers; return layers to remaining devices.
    var small = active.filter(function (index) {
      return index > 0 && counts[inputIds[index]] > 0 && counts[inputIds[index]] < 2;
    });
    if (small.length) {
      small.forEach(function (index) {
        dropped.push(names[index]);
        delete activeCaps[inputIds[index]];
        active = active.filter(function (item) { return item !== index; });
      });
      activeNames = active.map(function (index) { return inputIds[index]; });
      counts = allocate(total, activeCaps, activeNames);
      if (!counts) {
        status.textContent = "needs more memory";
        status.className = "mesh-planner__status mono is-over";
        return;
      }
    }

    var countsByIndex = [0, 0, 0];
    active.forEach(function (index) {
      countsByIndex[index] = counts[inputIds[index]] || 0;
    });
    var assignedTotal = countsByIndex.reduce(function (sum, value) { return sum + value; }, 0);

    status.textContent = "fits " + assignedTotal + "/" + total + " layers";
    status.className = "mesh-planner__status mono is-ok";
    bar.innerHTML = "";
    legend.innerHTML = "";
    stats.innerHTML = "";

    var cursor = 0;
    countsByIndex.forEach(function (count, index) {
      if (count <= 0) return;
      var segment = document.createElement("div");
      segment.className = "mesh-output-seg";
      segment.style.width = Math.max(2, (count / total) * 100) + "%";
      segment.style.background = colors[index];
      segment.title = names[index] + ": layers " + (cursor + 1) + "–" + (cursor + count);
      segment.textContent = count;
      bar.appendChild(segment);

      var item = document.createElement("span");
      item.className = "mesh-output-legend__item";
      var swatch = document.createElement("i");
      swatch.style.background = colors[index];
      item.appendChild(swatch);
      var label = document.createElement("span");
      label.textContent = names[index];
      item.appendChild(label);
      var countEl = document.createElement("b");
      countEl.className = "mono";
      countEl.textContent = "layers " + (cursor + 1) + "–" + (cursor + count);
      item.appendChild(countEl);
      legend.appendChild(item);
      cursor += count;
    });

    if (dropped.length) {
      var dropNote = document.createElement("p");
      dropNote.className = "mesh-output-warning";
      dropNote.textContent = "Dropped: " + dropped.join(", ") + " (under 2 usable layers).";
      legend.appendChild(dropNote);
    }

    var workerLayers = countsByIndex[1] + countsByIndex[2];
    var ratios = [];
    if (workerLayers > 0) {
      if (countsByIndex[1] > 0) ratios.push(countsByIndex[1] / workerLayers);
      if (countsByIndex[2] > 0) ratios.push(countsByIndex[2] / workerLayers);
    }
    var statRows = [
      ["Head layers", countsByIndex[0]],
      ["RPC layers", workerLayers],
      ["Total layers", total],
      ["Worker ratio", ratios.length ? ratios.map(function (value) { return formatNum(value); }).join(" : ") : "head only"]
    ];
    statRows.forEach(function (row) {
      var dt = document.createElement("dt");
      dt.textContent = row[0];
      var dd = document.createElement("dd");
      dd.className = "mono";
      dd.textContent = String(row[1]);
      stats.appendChild(dt);
      stats.appendChild(dd);
    });

    if (workerLayers > 0) {
      var devs = [];
      if (countsByIndex[1] > 0) devs.push("RPC0");
      if (countsByIndex[2] > 0) devs.push("RPC1");
      flags.textContent =
        "--rpc <worker endpoints> -sm layer -dev " +
        devs.join(",") +
        " -ts " +
        ratios.map(function (value) { return value.toFixed(4); }).join(",");
    } else {
      flags.textContent = "head-only · no RPC split needed";
    }
  }

  [layersInput, layerSizeInput, headInput, worker1Input, worker2Input].forEach(function (input) {
    input.addEventListener("input", plan);
    input.addEventListener("change", plan);
  });
  plan();
})();
