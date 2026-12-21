#!/usr/bin/env nu

# The paths a --location value names (see the header): a list as it is, a string split at its commas. Fails, before anything is
# written, when no path is left, or when the string is a nushell list literal, which would otherwise name the files "[a.json"
# and "b.json]" and exit 0.
def mcp-config-locations [location: oneof<list<string>, string>]: nothing -> list<string> {
    let paths = if ($location | describe | str starts-with "list") {
        $location
    } else {
        if ($location | str trim | str starts-with "[") {
            error make { msg: $"--location '($location)' looks like a list. From the command line give one path, or several separated by commas: --location a.json,b.json. A path that starts with [ is given as ./[name]." }
        }
        $location | split row "," | each { str trim } | where { $in != "" }
    }
    if ($paths | is-empty) {
        error make { msg: "--location names no file: give one path, or several separated by commas, as in --location a.json,b.json" }
    }
    $paths
}

# How git sees the file that save-private would write as `path`, asked before anything is written (issue #599):
#   none        no .git in the folder or above it (git is not asked; "Not seen" in the header of `apply mcp` says what that misses), or a directory (which save-private refuses)
#   ignored     in a repository, not tracked, and ignored
#   committable in a repository, neither tracked nor ignored: `git add -A` would add it
#   tracked     in the index, also when the file has been deleted: the next commit can publish what is written there
#   unknown     in a repository, but git cannot say (git is missing, or refuses a repository that another user owns)
# `reason` is what git said, for unknown.
def mcp-git-state [path: string]: nothing -> record<state: string, reason: string> {
    let target = ($path | path expand --no-symlink)  # the path save-private renames onto: a symlink there is replaced
    if ($target | path expand | path type) == "dir" { return { state: "none", reason: "" } }

    # git is asked from the nearest folder that exists: the target's folder need not exist yet, and a tracked file can have been
    # deleted together with its folder. A link to a folder is followed: the file is written behind it.
    mut dir = ($target | path dirname)
    mut below = [($target | path basename)]
    while ($dir | path expand | path type) != "dir" {
        $below = ($below | prepend ($dir | path basename))
        $dir = ($dir | path dirname)
    }
    let folder = ($dir | path expand)
    let name = ($below | path join)

    # A repository is found by a .git in the folder or above it, and only so: GIT_DIR and GIT_WORK_TREE are not read ("Not seen" in the header of `apply mcp` says why).
    # Looked for here, so that a file outside every repository needs no git.
    let parts = ($folder | path split)
    let in_repository = ($parts | enumerate | any {|part| $parts | first ($part.index + 1) | append ".git" | path join | path exists })
    if not $in_repository { return { state: "none", reason: "" } }

    do {
        # Set by a git hook, an alias or a shell, these change the answer. The first four make git answer for another repository
        # or index than the file's. The PATHSPECS ones change how it reads a path: under GIT_LITERAL_PATHSPECS the
        # :(literal,icase) below is part of the name, so a tracked file is not found, and check-ignore fails.
        hide-env --ignore-errors GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_LITERAL_PATHSPECS GIT_GLOB_PATHSPECS GIT_NOGLOB_PATHSPECS GIT_ICASE_PATHSPECS
        let failed = {|result| { state: "unknown", reason: ($result.stderr | str trim | lines | get 0? | default $"git exited with ($result.exit_code)") } }
        let listed = try {
            # literal: a name with [ ] or * is that name, not a pattern. icase: where the file system ignores case (macOS),
            # .MCP.json is the tracked .mcp.json and writing it replaces that file. core.ignorecase is not asked, since the
            # environment can override it: on a file system that does tell them apart, the flag writes such a file.
            ^git -C $folder ls-files --error-unmatch -- (":(literal,icase)" + $name) | complete
        } catch {|err|
            { exit_code: -1, stderr: $"git could not be run: ($err.msg)" }
        }
        match $listed.exit_code {
            0 => { state: "tracked", reason: "" }
            1 => {
                let ignored = (^git -C $folder check-ignore --quiet -- $"./($name)" | complete)
                match $ignored.exit_code {
                    0 => { state: "ignored", reason: "" }
                    1 => { state: "committable", reason: "" }
                    _ => (do $failed $ignored)
                }
            }
            _ => (do $failed $listed)
        }
    }
}

# Creates the MCP servers configuration file.
#
# --enable-taskmaster writes the Anthropic API key and --enable-github the GitHub token into the file in clear
# text. A file that holds either is a new regular file of mode 0600: it is created empty and already at 0600 (under
# a restrictive umask, so it never has a looser mode, not even for an instant) and only then filled, so no secret
# is written into a file that another user can open. An existing file is replaced, a symlink too, and the
# file it pointed to is not written; a write that fails leaves the old file as it was. A configuration that holds
# neither is written as it always was, with the mode the umask gives. See save-private in scripts/common.nu.
#
# A file that holds either is not written where a commit would publish it, in a repository it can find (see "Not seen" below): the run fails, before anything is written to any
# location, when git tracks a location (a name that differs from a tracked one only in case counts), or when a location lies in
# a repository and git cannot say whether it does (see mcp-git-state). The default, .mcp.json, is tracked in this repository, so here a run that writes a key or token names another
# file with --location (.mcp.local.json is ignored here; a client does not read it on its own: claude --mcp-config
# .mcp.local.json). --allow-tracked-file true writes it all the same. A location that git neither tracks nor ignores is written,
# with a warning. A configuration without a key or token is not checked.
#
# Not seen (GitHub issue #706): a git repository is found only by a .git in the target's folder or above it. A file tracked by a
# repository whose git directory is elsewhere, a bare repository with a separate work tree as used for dotfiles
# (git --git-dir=$HOME/.dotfiles --work-tree=$HOME), is taken for a file in no repository, whatever GIT_DIR and GIT_WORK_TREE say: the key
# or token is written into it with no refusal and no warning. Keep such a file out of that work tree, or point --location at a
# file outside it. GIT_DIR and GIT_WORK_TREE are not read, on purpose: a git hook sets them for another repository, so reading
# them could make this check judge the wrong one (they are cleared for the git calls it makes).
#
# --location is one path, or several. From the command line it is a string: one path, or several separated by commas
# (--location a.json,b.json; blanks around a path and empty entries are dropped). From nushell code it is also a list, used as
# it is. A string that is a list literal ('[a.json, b.json]') or names no path, and an empty list, are refused before anything
# is written. A path that holds a comma can only be given in a list, and one that starts with [ is given as ./[name]. Giving the
# flag twice uses the last one (nushell's rule).
#
# Each --enable-* flag takes true or false, so --enable-git true turns it on; the flag alone is a parse error.
#
# Usage, from the command line (each line runs as it is written; see tests/unit/scripts/mcp-nu-location.test.ts):
# > ./nlp.nu apply mcp
# > ./nlp.nu apply mcp --location my-custom-path.json
# > ./nlp.nu apply mcp --location my-custom-path.json,another-path.json
# > ./nlp.nu apply mcp --memory-file-path /custom/memory.json --anthropic-api-key XYZ --github-token ABC
# > ./nlp.nu apply mcp --enable-playwright true
# > ./nlp.nu apply mcp --enable-context7 true
# > ./nlp.nu apply mcp --enable-git true
# > ./nlp.nu apply mcp --enable-nlp-ms true --kubeconfig /path/to/kubeconfig
# > ./nlp.nu apply mcp --enable-nlp-ms true --nlp-ms-version 1.2.3
# > ./nlp.nu apply mcp --enable-taskmaster true
# > ./nlp.nu apply mcp --enable-memory true
# > ./nlp.nu apply mcp --enable-github true
# > ./nlp.nu apply mcp --location .mcp.local.json --enable-taskmaster true --enable-github true
# > ./nlp.nu apply mcp --enable-taskmaster true --allow-tracked-file true
#
# From nushell code, with a list:
# > main apply mcp --location [ my-custom-path.json, another-path.json ]
#
def --env "main apply mcp" [
    # list<string> comes first in the oneof: nushell tries the shapes in order, and with string first it takes a list literal in nushell code as a string.
    --location: oneof<list<string>, string> = [".mcp.json"], # Path(s) where the MCP servers configuration file will be created: one path, or several separated by commas (`.cursor/mcp.json,.roo/mcp.json,.vscode/mcp.json,mcp.json`); a list too, from nushell code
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
    --enable-github = false,                 # Enable GitHub MCP server (requires GitHub token)
    --allow-tracked-file = false             # Write a key or token into a location even though git tracks it, or cannot say whether it does
] {
    # First, so that a --location that names nothing stops the run before any value is looked at, let alone written.
    let output_locations = mcp-config-locations $location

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

    # Every location is checked before the first one is written, so a refused run writes nothing and creates no folder.
    let git_states = if $holds_secret {
        $output_locations | each {|location| mcp-git-state $location | insert location $location }
    } else {
        []
    }
    let refused = ($git_states | where state in ["tracked", "unknown"])
    if (not $allow_tracked_file) and ($refused | is-not-empty) {
        let why = ($refused | each {|it|
            if $it.state == "tracked" { $"($it.location): git tracks it" } else { $"($it.location): git cannot say whether it tracks it \(($it.reason)\)" }
        } | str join "; ")
        error make {
            msg: $"apply mcp would write a key or token into a file that the next commit could publish. ($why). Nothing was written."
            help: "Name a file git ignores, for example --location .mcp.local.json, or pass --allow-tracked-file true to write it anyway."
        }
    }

    for $output_location in $output_locations {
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

    for $file in $git_states {
        let risk = match $file.state {
            "tracked" => "git tracks it: do not commit it."
            "unknown" => "git cannot say whether it tracks it: do not commit it."
            "committable" => "git does not ignore it: `git add -A` would commit it. Add it to .gitignore."
            _ => ""
        }
        if $risk != "" {
            print $"Warning: ($file.location) holds a key or token and ($risk)"
        }
    }
} 