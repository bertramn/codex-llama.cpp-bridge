require "json"

class CodexLlamaCppBridge < Formula
  desc "Bridge OpenAI Codex to llama.cpp's native Responses API"
  homepage "https://github.com/bertramn/codex-llama.cpp-bridge"
  url "https://registry.npmjs.org/codex-llama.cpp-bridge/-/codex-llama.cpp-bridge-0.0.1.tgz"
  sha256 "acb53fd252c0b0340bfa308aabddde1d0737d10347611d2ab266571dfd26a008"
  license "MIT"

  depends_on "node"

  def install
    example = buildpath/"examples/llama.cpp/bridge.config.json"
    config = JSON.parse((example.exist? ? example : buildpath/"examples/bridge.config.json").read)
    unless example.exist?
      config["webSearchTool"] = { "namespace" => "mcp__exa", "tool" => "web_search_exa" }
    end
    (buildpath/"bridge.config.json").write(JSON.pretty_generate(config) + "\n")
    (etc/name).install "bridge.config.json"

    libexec.install "dist", "examples", "package.json"
    bin.mkpath
    (bin/name).write <<~SH
      #!/bin/sh
      exec "#{Formula["node"].opt_bin}/node" "#{libexec}/dist/cli.mjs" "$@"
    SH
    (bin/name).chmod(0755)
  end

  def post_install
    (var/"log"/name).mkpath
  end

  service do
    run [opt_bin/"codex-llama-cpp-bridge", etc/"codex-llama-cpp-bridge/bridge.config.json"]
    keep_alive true
    log_path var/"log/codex-llama-cpp-bridge/stdout.log"
    error_log_path var/"log/codex-llama-cpp-bridge/stderr.log"
  end

  test do
    assert_equal version.to_s, shell_output("#{bin/name} --version").strip
    system bin/name, "--init", testpath
    config = JSON.parse((testpath/"bridge.config.json").read)
    assert_equal({ "host" => "127.0.0.1", "port" => 10901 }, config.fetch("listen"))
    assert_equal "http://127.0.0.1:5656/v1", config.fetch("upstream")
  end
end
