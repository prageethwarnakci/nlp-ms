#!/usr/bin/env nu

# Creates the MCP servers configuration file.
#
# --enable-taskmaster writes the Anthropic API key and --enable-github the GitHub token into the file in clear
# text. A file that holds either is a new regular file of mode 0600: it is created empty, set to 0600 and only
# then filled, so no secret is written into a file that another user can open (a handle opened in the instant
# before the chmod is the one exception, as for dotenv-set). An existing file is replaced, a symlink too, and the
# file it pointed to is not written; a write that fails leaves the old file as it was. A configuration that holds
# neither is written as it always was, with the mode the umask gives. See save-private in scripts/common.nu.
#
# Usage:
# > main apply mcp
# > main apply mcp --location my-custom-path.json
# > main apply mcp --location [ my-custom-path.json, another-path.json ]
# > main apply mcp --memory-file-path /custom/memory.json --anthropic-api-key XYZ --github-token ABC
# > main apply mcp --enable-playwright
# > main apply mcp --enable-context7
# > main apply mcp --enable-git
# > main apply mcp --enable-nlp-ms --kubeconfig /path/to/kubeconfig
# > main apply mcp --enable-nlp-ms --nlp-ms-version 1.2.3
# > main apply mcp --enable-taskmaster
# > main apply mcp --enable-memory
# > main apply mcp --enable-github
#
def --env "main apply mcp" [
    --location: list<string> = [".mcp.json"], # Path(s) where the MCP servers configuration file will be created (e.g., `".cursor/mcp.json", ".roo/mcp.json", ".vscode/mcp.json", "mcp.json"`)
    --memory-file-path: string = "",         # Path to the memory file for the memory MCP server. If empty, defaults to an absolute path for 'memory.json' in CWD.
    --anthropic-api-key: string = "",        # Anthropic API key for the taskmaster-ai MCP server. If empty, $env.ANTHROPIC_API_KEY is used if set.
    --github-token: string = "",             # GitHub Personal Access Token for the github MCP server. If empty, $env.GITHUB_TOKEN is used if set.
    --kubeconfig: string = "",               # Path to kubeconfig file for nlp-ms MCP server. If empty, $env.KUBECONFIG is used if set.
    --nlp-ms-version: string = "latest",     # Version of nlp-ms MCP server to use. Defaults to 'latest'
    --enable-playwright = false,             # Enable Playwright MCP server for browser automation
    --enable-context7 = false,               # Enable Context7 MCP server
    --enable-git = false,                    # Enable Git MCP server
    --enable-nlp-ms = false,                 # Enable nlp-ms MCP server
    --enable-taskmaster = false,             # Enable taskmaster-ai MCP server (requires Anthropic API key)
    --enable-memory = false,                 # Enable memory MCP server
    --enable-github = false                  # Enable GitHub MCP server (requires GitHub token)
] {
    let resolved_memory_file_path = if $memory_file_path == "" {
        (pwd) | path join "memory.json" | path expand
    } else {
        $memory_file_path
    }

    let resolved_anthropic_api_key = if $anthropic_api_key != "" {
        $anthropic_api_key
    } else if ("ANTHROPIC_API_KEY" in $env) {
        $env.ANTHROPIC_API_KEY
    } else {
        ""
    }

    let resolved_github_token = if $github_token != "" {
        $github_token
    } else if ("GITHUB_TOKEN" in $env) {
        $env.GITHUB_TOKEN
    } else {
        ""
    }

    let resolved_kubeconfig = if $kubeconfig != "" {
        $kubeconfig
    } else if ("KUBECONFIG" in $env) {
        $env.KUBECONFIG
    } else {
        ""
    }

    mut mcp_servers_map = {}

    # True once an entry that holds the Anthropic key or the GitHub token is in the map. The file is then written
    # with save-private (scripts/common.nu) at mode 0600. Set it wherever an entry that carries a secret is added.
    mut holds_secret = false

    if $enable_memory {
        $mcp_servers_map = $mcp_servers_map | upsert "memory" {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-memory"],
            env: {
                MEMORY_FILE_PATH: $resolved_memory_file_path
            }
        }
    }

    if $enable_context7 {
        $mcp_servers_map = $mcp_servers_map | upsert "context7" {
            command: "npx",
            args: ["-y", "@upstash/context7-mcp"]
        }
    }

    if $enable_taskmaster and $resolved_anthropic_api_key != "" {
        $mcp_servers_map = $mcp_servers_map | upsert "taskmaster" {
            command: "npx",
            args: ["-y", "--package=task-master-ai", "task-master-ai"],
            env: {
                ANTHROPIC_API_KEY: $resolved_anthropic_api_key
            }
        }
        $holds_secret = true
    }

    if $enable_github and $resolved_github_token != "" {
        $mcp_servers_map = $mcp_servers_map | upsert "github" {
            command: "docker",
            args: ["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"],
            env: {
                GITHUB_PERSONAL_ACCESS_TOKEN: $resolved_github_token
            }
        }
        $holds_secret = true
    }

    if $enable_playwright {
        $mcp_servers_map = $mcp_servers_map | upsert "playwright" {
            command: "npx",
            args: ["-y", "@playwright/mcp@latest"]
        }
    }

    if $enable_git {
        $mcp_servers_map = $mcp_servers_map | upsert "git" {
            command: "uvx",
            args: ["mcp-server-git"]
        }
    }

    if $enable_nlp_ms and $resolved_anthropic_api_key != "" and $resolved_kubeconfig != "" {
        $mcp_servers_map = $mcp_servers_map | upsert "nlp-ms" {
            command: "npx",
            args: ["-y", $"--package=@prageethw/nlp-ms@($nlp_ms_version)", "nlp-ms-mcp"],
            env: {
                KUBECONFIG: $resolved_kubeconfig,
                NLP_MS_SESSION_DIR: "./tmp/sessions"
            }
        }
    }

    let config_record = { mcpServers: $mcp_servers_map }
    let config_json = ($config_record | to json --indent 2)

    for $output_location in $location {
        let parent_dir = $output_location | path dirname
        if not ($parent_dir | path exists) {
            mkdir $parent_dir
            print $"Created directory: ($parent_dir)"
        }
        if $holds_secret {
            save-private $output_location $config_json
        } else {
            $config_json | save -f $output_location
        }
        print $"MCP servers configuration file created at: ($output_location)"
    }
} 