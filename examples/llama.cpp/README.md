# llama.cpp with Codex

For the standard setup, follow the [local inference quick start](../../README.md#local-inference). This folder contains the llama.cpp router preset, bridge config, Codex profile, and model catalog.

## Start at Boot on macOS

These launchd jobs start at boot and run as the account you select in `service_user`. The `llama.cpp` job starts the router on `127.0.0.1:5656`, loads Qwen4 Q8_0 from [models.ini](models.ini), and keeps at most one model loaded. The bridge listens on `127.0.0.1:10901` and reads an explicit JSON config.

Use this setup when both services must be available before login. It installs system LaunchDaemons and keeps configuration and logs under the Homebrew prefix. For services that start at login, use the [Homebrew setup](../../README.md#run-the-bridge-with-homebrew-services). [Apple launchd guide](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html)

| Path under `brew --prefix`                              | Contents                                     |
| ------------------------------------------------------- | -------------------------------------------- |
| `etc/llama.cpp/`                                        | Rendered llama.cpp plist and model preset    |
| `etc/codex-llama.cpp-bridge/`                           | Bridge JSON configuration and rendered plist |
| `var/lib/llama.cpp/models/`                             | Model cache selected by `LLAMA_CACHE`        |
| `var/log/llama.cpp/`, `var/log/codex-llama.cpp-bridge/` | Service logs                                 |
| `libexec/codex-llama.cpp-bridge/`                       | Installed bridge build from this checkout    |

### Install the Files

Run these commands from the checkout with Homebrew's `llama.cpp` and Node.js installed. Start with a successful `pnpm build`. Use your regular Mac account as the service user, or set `service_user` to an existing dedicated account. The service uses its configured model cache. An empty cache triggers a download on first start. [llama.cpp model cache](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md#using-multiple-models)

```sh
brew_prefix="$(brew --prefix)"
service_user="$(id -un)"
bridge_dir="$brew_prefix/libexec/codex-llama.cpp-bridge"
bridge_config="$brew_prefix/etc/codex-llama.cpp-bridge/bridge.config.json"
llama_preset="$brew_prefix/etc/llama.cpp/models.ini"

sudo install -d -m 0755 \
  "$brew_prefix/etc/llama.cpp" \
  "$brew_prefix/etc/codex-llama.cpp-bridge" \
  "$bridge_dir"
sudo install -d -m 0750 -o "$service_user" \
  "$brew_prefix/var/lib/llama.cpp" \
  "$brew_prefix/var/lib/llama.cpp/models" \
  "$brew_prefix/var/log/llama.cpp" \
  "$brew_prefix/var/log/codex-llama.cpp-bridge"

sudo cp -R dist examples "$bridge_dir/"
sudo install -m 0644 package.json "$bridge_dir/package.json"
if [ ! -e "$bridge_config" ]; then
  sudo install -m 0644 examples/llama.cpp/bridge.config.json "$bridge_config"
fi
if [ ! -e "$llama_preset" ]; then
  sudo install -m 0644 examples/llama.cpp/models.ini "$llama_preset"
fi
```

The bridge serves from this installed build. After an upgrade, rebuild and copy the files again. The conditional copies preserve the bridge JSON and llama.cpp model preset across upgrades.

### Register the Jobs

Stop any foreground or login services already listening on ports `5656` or `10901`. In the same shell, render and install the templates. The editable plist sources stay under `etc`. launchd loads copies from `/Library/LaunchDaemons`.

```sh
(
  set -e
  render_dir="$(mktemp -d)"
  trap 'rm -f "$render_dir/llama.cpp.plist" "$render_dir/local.codex-llama.cpp-bridge.plist"; rmdir "$render_dir"' EXIT
  for job in llama.cpp local.codex-llama.cpp-bridge; do
    config_dir="$brew_prefix/etc/${job#local.}"
    sed -e "s|__BREW_PREFIX__|$brew_prefix|g" \
      -e "s|__SERVICE_USER__|$service_user|g" \
      "examples/llama.cpp/launchd/$job.plist" > "$render_dir/$job.plist"
    plutil -lint -- "$render_dir/$job.plist"
    sudo install -o root -g wheel -m 0644 "$render_dir/$job.plist" "$config_dir/$job.plist"
    sudo install -o root -g wheel -m 0644 "$config_dir/$job.plist" "/Library/LaunchDaemons/$job.plist"
  done

  sudo launchctl bootstrap system /Library/LaunchDaemons/llama.cpp.plist
  sudo launchctl bootstrap system /Library/LaunchDaemons/local.codex-llama.cpp-bridge.plist
)
```

Once llama.cpp has loaded the model, check the upstream and the route Codex uses.

```sh
curl --fail --silent --show-error http://127.0.0.1:5656/v1/models
curl --fail --silent --show-error http://127.0.0.1:10901/v1/models
```

After a bridge JSON change or a rebuild, restart the bridge with `sudo launchctl kickstart -k system/local.codex-llama.cpp-bridge`. For a plist change, boot out that job, install its updated plist, and bootstrap it again. Use `sudo launchctl print system/<label>` to inspect a job and check its stderr log when startup fails.
