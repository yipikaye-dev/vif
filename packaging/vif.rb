# Homebrew tap template. Replace each SHA256_* placeholder with the lowercase
# archive digest from the corresponding verified release before publication.
class Vif < Formula
  desc "Compact code, log and web context for coding agents"
  homepage "https://vif.yipikaye.dev"
  version "0.6.11"

  on_macos do
    depends_on arch: :arm64
    url "https://github.com/yipikaye-dev/vif/releases/download/v#{version}/vif-#{version}-macos-arm64.tar.gz"
    sha256 "SHA256_MACOS_ARM64"
  end

  on_linux do
    on_arm do
      url "https://github.com/yipikaye-dev/vif/releases/download/v#{version}/vif-#{version}-linux-arm64.tar.gz"
      sha256 "SHA256_LINUX_ARM64"
    end
    on_intel do
      url "https://github.com/yipikaye-dev/vif/releases/download/v#{version}/vif-#{version}-linux-x86_64.tar.gz"
      sha256 "SHA256_LINUX_X86_64"
    end
  end

  def install
    bin.install "vif", "vifd"
    doc.install "THIRD_PARTY_NOTICES", "docs", "examples"
  end

  test do
    assert_equal "vif #{version}", shell_output("#{bin}/vif --version").strip
    assert_equal "vif #{version}", shell_output("#{bin}/vifd --version").strip
    (testpath/"probe.txt").write("hello\n")
    assert_equal "hello\n", shell_output("#{bin}/vif read probe.txt")
    system bin/"vif", "init", "--codex", "--dry-run"
    refute_predicate testpath/"AGENTS.md", :exist?
  end
end
