class RaconCli < Formula
  desc "RACoN terminal coding agent, streaming inference client, and distributed worker"
  homepage "https://racon.metademic.org"
  url "https://racon.metademic.org/downloads/metademic-racon-1.7.1.tgz"
  sha256 "1fba849d8664becaea9a9e7535a53a32e754eb04f01267cadb71da330ad4a1da"
  license "Apache-2.0"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args, "--ignore-scripts"
    bin.install_symlink libexec.glob("bin/*")
  end

  def caveats
    <<~EOS
      Connect the CLI and turn this Mac into a RACoN worker:
        1. Paste a key from https://racon.metademic.org/chat/profile:
             racon-cli login
        2. Download/select a model and install the login startup service:
             racon-cli setup
      Check the worker with: racon-cli service status
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/racon-cli --version")
  end
end
