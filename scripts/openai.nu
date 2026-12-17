#!/usr/bin/env nu

# Retrieves OpenAI token
#
# Returns:
# A record with token, and saves values to .env file
def --env "main get openai" [] {

    # Optional key (used for embeddings): use the env var if set, otherwise skip silently (never prompt)
    let openai_api_key = ($env.OPENAI_API_KEY? | default "")

    if ($openai_api_key | is-not-empty) {
        print $"(ansi green_bold)Using OPENAI_API_KEY from environment(ansi reset)"
        # dotenv-set (scripts/common.nu) writes .env as a file only its owner can read (mode 0600)
        dotenv-set OPENAI_API_KEY $openai_api_key
    }

    {token: $openai_api_key}

}
