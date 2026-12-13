# Ollama with Codex

Start Ollama on loopback with a context size that matches the [model catalog](models.json).

```sh
OLLAMA_HOST=127.0.0.1:11434 OLLAMA_CONTEXT_LENGTH=64000 ollama serve
```

In another terminal, pull the models you want.

```sh
ollama pull gemma4:31b-mlx
ollama pull gemma4:e2b-mlx
```

From this example directory, install the profile and catalog.

```sh
codex_config_dir="${CODEX_HOME:-$HOME/.codex}"
mkdir -p "$codex_config_dir/local-inference/ollama"
cp -i ollama.config.toml "$codex_config_dir/"
cp -i models.json "$codex_config_dir/local-inference/ollama/"
codex --profile ollama
```

The profile connects directly to Ollama’s Responses endpoint on port 11434. Ask Codex to use Exa for a web search. To switch models, use `/model` or start with `codex --profile ollama --model gemma4:e2b-mlx`. When adding a model, use its exact ID from `ollama list` and match the context size you serve. [Ollama API compatibility](https://docs.ollama.com/api/openai-compatibility)
