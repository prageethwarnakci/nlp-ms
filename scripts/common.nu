#!/usr/bin/env nu

# The variable name a .env line assigns, or "" when it assigns none (a blank or
# comment line). Accepts the spellings a shell does: `KEY=v`, `export KEY=v`,
# `export  KEY=v` (any run of blanks after export), and blanks before the line or
# around the `=`. `KEY2=`, `MYKEY=`, `# KEY=` and a KEY inside a value are not KEY.
def dotenv-line-key [line: string]: nothing -> string {
    let found = ($line | parse --regex '^\s*(?:export\s+)?([^=\s#]+)\s*=')
    if ($found | is-empty) { "" } else { $found.0.capture0 }
}

# Writes `export KEY=value` into .env, replacing any existing line for that
# key (however it is spelled, see dotenv-line-key) instead of appending a
# duplicate. Callers that invoke their setup function more than once (e.g.
# `main apply nlp-ms` run directly, without going through `main setup`'s
# upfront `rm .env`) would otherwise stack a fresh copy of every managed var on
# top of the old ones every time.
#
# The first line for the key is replaced where it is, any further one is dropped,
# every other line keeps its content and order, and the key is appended when
# there was none. Blank lines at the end of the file are dropped, so it ends with
# exactly one newline, also when it ended with none or with several.
#
# .env is never written in place: save-private (below) puts the new content in
# a temp file in the same directory, which is created empty under a restrictive
# umask, so it is mode 0600 from the moment it exists and before any secret is
# written to it, and renames it over .env. A write that fails (disk full, a size
# limit) therefore leaves the old .env as it was, and the temp file is removed.
# A process killed in the middle can leave the 0600 temp file (.env.tmp-*)
# behind, never a cut .env.
#
# What this changes against writing .env in place: the result is always a new
# regular file of mode 0600, so a read-only (0444) .env is replaced, not refused,
# and a symlinked .env is replaced by a regular file (the link target is not
# written). It needs write permission on the directory, not on .env: in a
# directory that is not writable the temp file cannot be created, the call fails
# with "Permission denied" and .env stays as it was. A single-file bind mount of
# .env cannot be renamed over, so it is not supported. Lines go through `lines`,
# so CRLF endings become LF.
def dotenv-set [key: string, value: string] {
    let existing = if (".env" | path exists) { open --raw .env | lines } else { [] }
    let line = $"export ($key)=($value)"
    let has_key = ($existing | any {|l| (dotenv-line-key $l) == $key })
    let updated = if $has_key {
        $existing | reduce --fold {lines: [], done: false} {|l, acc|
            if (dotenv-line-key $l) != $key {
                {lines: ($acc.lines | append $l), done: $acc.done}
            } else if $acc.done {
                $acc
            } else {
                {lines: ($acc.lines | append $line), done: true}
            }
        } | get lines
    } else {
        $existing | append $line
    }
    let updated = ($updated | reverse | skip while {|l| $l == "" } | reverse)

    save-private .env (($updated | str join "\n") + "\n")
}

# Saves `content`, which holds a secret, as the file `path`: the file is created empty, already
# mode 0600, and only then filled, so no secret is written into a file that another user can open,
# and a write that fails leaves the old file as it was and no temp file.
# `$content | save --force $path` creates the file with the process umask (world-readable at the
# usual 022), keeps the mode of a file that is already there, writes through a symlink and leaves
# a cut file when the write fails halfway (issue #576, same as #527 and #553).
#
# The content goes to a temp file next to `path` (the same directory, so the rename is atomic),
# and the temp file is renamed over `path`. dotenv-set writes .env through this helper. The temp
# file is created empty under the umask rwx------ (077), so it is mode 0600 from the moment it
# exists. Created at the process umask and set to 0600 afterwards, it had that umask's mode in
# between (644 under 022, 666 under 000), and a handle that another user opened then stayed valid
# (issue #604). The caller's umask is put back as soon as the file exists, and when the call
# fails. `chmod 600` follows anyway, as a second line where the umask has no effect, and only
# then is the content written. A write that fails leaves the old file as it was, at the mode it
# had, and the temp file is removed. A process killed in the middle can leave the 0600 temp file
# (<path>.tmp-*) behind, which .gitignore ignores for the locations scripts/mcp.nu lists, and
# .env* for .env. `path` itself changes only by the rename.
#
# The umask belongs to the whole process, so this helper must not run in parallel with other
# code that creates files (par-each, a job). No script here does.
#
# What this changes against `save --force`: after a successful call `path` is a new regular file
# of mode 0600, so a read-only (0444) file is replaced, not refused, and a symlink at `path` is
# replaced by a regular file: the file it pointed to is not written. It needs write permission on
# the directory, not on the file, and a single-file bind mount is not supported (it cannot be
# renamed over). A directory at `path`, or a symlink to one, is refused: `mv` would move the temp
# file into it.
#
# `path` may be relative or start with `~`. It is expanded once, here: `save` expands `~` itself,
# but the `chmod` and `mv` below do not, and would fail on it.
def save-private [path: string, content: string] {
    if ($path | path expand | path type) == "dir" {
        error make { msg: $"($path) is a directory, not a file" }
    }
    let target = ($path | path expand --no-symlink)
    let tmp = $"($target).tmp-(random uuid)"
    let mask = (umask "rwx------")
    try {
        "" | save $tmp
        umask $mask | ignore
        chmod 600 $tmp
        $content | save --force $tmp
        mv --force $tmp $target
    } catch {|err|
        umask $mask | ignore
        rm --force $tmp
        error make $err.raw
    }
}

# An AWS credential must be one non-empty line: a line break would add lines to
# .env and to a credentials file. The message never contains the value.
def check-aws-credential [name: string, value: string] {
    if ($value | str trim | is-empty) {
        error make { msg: $"($name) must not be empty" }
    }
    if ($value =~ '[\r\n]') {
        error make { msg: $"($name) must be a single line" }
    }
}

# Prompts user to select a cloud provider from available options
#
# Returns:
# The selected provider name and saves it to .env file
def "main get provider" [
    --providers = [aws azure google kind upcloud]  # List of cloud providers to choose from
] {

    let message = $"
Right now, only providers listed below are supported in this demo.
Please send an email to (ansi yellow_bold)viktor@farcic.com(ansi reset) if you'd like to add additional providers.

(ansi yellow_bold)Select a provider(ansi green_bold)"

    let provider = $providers | input list $message
    print $"(ansi reset)"

    $"export PROVIDER=($provider)\n" | save --append .env

    $provider
}

# Prints a reminder to source the environment variables
def "main print source" [] {

    print $"
Execute `(ansi yellow_bold)source .env(ansi reset)` to load the environment variables.
"

}

# Removes temporary files created during script execution
def "main delete temp_files" [] {

    rm --force .env

    rm --force kubeconfig*.yaml

}

# Retrieves and configures credentials for the specified cloud provider
#
# Examples:
# > main get creds aws
# > main get creds azure
def --env "main get creds" [
    provider: string,  # The cloud provider to configure credentials for (aws, azure, google)
] {

    mut creds = {provider: $provider}

    if $provider == "google" {

        gcloud auth login


    } else if $provider == "aws" {

        let aws_access_key_id = if AWS_ACCESS_KEY_ID in $env {
            $env.AWS_ACCESS_KEY_ID
        } else {
            input $"(ansi green_bold)Enter AWS Access Key ID: (ansi reset)"
        }

        let aws_secret_access_key = if AWS_SECRET_ACCESS_KEY in $env {
            $env.AWS_SECRET_ACCESS_KEY
        } else {
            let secret = input $"(ansi green_bold)Enter AWS Secret Access Key: (ansi reset)" --suppress-output
            print ""
            $secret
        }

        let aws_account_id = if AWS_ACCOUNT_ID in $env {
            $env.AWS_ACCOUNT_ID
        } else {
            input $"(ansi green_bold)Enter AWS Account ID: (ansi reset)"
        }

        # Nothing is written before all three values are known to be usable, so a
        # run that fails here leaves no half-filled .env behind.
        check-aws-credential AWS_ACCESS_KEY_ID $aws_access_key_id
        check-aws-credential AWS_SECRET_ACCESS_KEY $aws_secret_access_key
        check-aws-credential AWS_ACCOUNT_ID $aws_account_id

        # dotenv-set writes .env as a file only its owner can read (mode 0600, also
        # when it was world-readable before) and replaces a key's line instead of
        # appending another copy on every run.
        dotenv-set AWS_ACCESS_KEY_ID $aws_access_key_id
        dotenv-set AWS_SECRET_ACCESS_KEY $aws_secret_access_key
        dotenv-set AWS_ACCOUNT_ID $aws_account_id

        $creds = (
            $creds
                | upsert aws_access_key_id $aws_access_key_id
                | upsert aws_secret_access_key $aws_secret_access_key
                | upsert aws_account_id $aws_account_id
        )

    } else if $provider == "azure" {

        mut tenant_id = ""

        if AZURE_TENANT in $env {
            $tenant_id = $env.AZURE_TENANT
        } else {
            $tenant_id = input $"(ansi green_bold)Enter Azure Tenant ID: (ansi reset)"
        }
        $creds = ( $creds | upsert tenant_id $tenant_id )

        az login --tenant $tenant_id
    
    } else {

        print $"(ansi red_bold)($provider)(ansi reset) is not a supported."
        exit 1

    }

    $creds

}
