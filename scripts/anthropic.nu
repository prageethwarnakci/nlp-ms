#!/usr/bin/env nu

# Retrieves Anthropic token
#
# Returns:
# A record with token, and saves values to .env file
def --env "main get anthropic" [] {

    # Optional key: use the env var if set, otherwise skip silently (never prompt)
    let anthropic_api_key = ($env.ANTHROPIC_API_KEY? | default "")

    if ($anthropic_api_key | is-not-empty) {
        print $"(ansi green_bold)Using ANTHROPIC_API_KEY from environment(ansi reset)"
        # dotenv-set (scripts/common.nu) writes .env as a file only its owner can read (mode 0600)
        dotenv-set ANTHROPIC_API_KEY $anthropic_api_key
    }

    {token: $anthropic_api_key}

}
