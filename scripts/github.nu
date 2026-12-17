#!/usr/bin/env nu

# Retrieves GitHub token
#
# Returns:
# A record with token, and saves values to .env file
def --env "main get github" [] {

    # Optional key: use the env var if set, otherwise skip silently (never prompt)
    let github_token = ($env.GITHUB_TOKEN? | default "")

    if ($github_token | is-not-empty) {
        print $"(ansi green_bold)Using GITHUB_TOKEN from environment(ansi reset)"
        # dotenv-set (scripts/common.nu) writes .env as a file only its owner can read (mode 0600)
        dotenv-set GITHUB_TOKEN $github_token
    }

    {token: $github_token}

}
