class LlamaCpp < Formula
  desc "Run llama.cpp as a managed service for the Codex bridge"
  homepage "https://github.com/bertramn/codex-llama.cpp-bridge"
  url "https://registry.npmjs.org/codex-llama.cpp-bridge/-/codex-llama.cpp-bridge-0.0.1.tgz"
  sha256 "acb53fd252c0b0340bfa308aabddde1d0737d10347611d2ab266571dfd26a008"
  license "MIT"

  depends_on "llama.cpp"

  def install
    example = buildpath/"examples/llama.cpp/models.ini"
    # Release 0.0.1 does not ship the router preset.
    preset = if example.exist?
      example.read
    else
      <<~INI
        version = 1

        [ggml-org/Qwen4-35B-A3B-GGUF:Q8_0]
        hf = ggml-org/Qwen4-35B-A3B-GGUF:Q8_0
        ctx-size = 200192
        spec-type = draft-mtp
        spec-draft-n-max = 3
        load-on-startup = true

        [google/gemma-4-E2B-it-qat-q4_0-gguf:Q4_0]
        hf = google/gemma-4-E2B-it-qat-q4_0-gguf:Q4_0
        hf-file = gemma-4-E2B_q4_0-it.gguf
        mmproj-auto = false
        ctx-size = 90112

        [google/gemma-4-12B-it-qat-q4_0-gguf:Q4_0]
        hf = google/gemma-4-12B-it-qat-q4_0-gguf:Q4_0
        hf-file = gemma-4-12b-it-qat-q4_0.gguf
        mmproj-auto = false
        ctx-size = 200192
      INI
    end
    pkgshare.mkpath
    (pkgshare/"models.ini").write preset
    (buildpath/"models.ini").write preset
    (etc/"llama.cpp").install buildpath/"models.ini"
  end

  def post_install
    (var/"log/llama.cpp").mkpath
  end

  service do
    name macos: "llama.cpp"
    run [Formula["llama.cpp"].opt_bin/"llama-server", "--host", "127.0.0.1", "--port", "5656",
         "--models-preset", etc/"llama.cpp/models.ini", "--models-max", "1"]
    keep_alive true
    log_path var/"log/llama.cpp/stdout.log"
    error_log_path var/"log/llama.cpp/stderr.log"
  end

  test do
    assert_match "load-on-startup = true", (pkgshare/"models.ini").read
    system Formula["llama.cpp"].opt_bin/"llama-server", "--version"
  end
end
