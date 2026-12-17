## ADDED Requirements

### Requirement: A quoted credential value ends where another credential begins
The redaction that the bounded-text rule applies (`safeErrorText`) SHALL end a quoted credential value, as it ends it at its own closing quote, in front of whitespace followed by another credential's key (a key the redaction recognises, optionally quoted) and its `=` or `:`. A quote that was opened by a value written over more than one line, and whose closing quote is not in the text, SHALL NOT be paired with the opening quote of a credential that follows it, so that credential's value is redacted too and no part of it, and no part of the first value (apart from the exception below), is left readable. The redaction SHALL NOT show any text of a credential VALUE that the redaction before this change hid, with one exception in the key position (below): where cutting a quoted value in front of a credential-shaped `key=` of its own would leave the rest of that value readable (`password="my token=ABC done" end`), the whole quoted value is redacted as before (the redaction is the union of both readings). The one exception: the key of a credential written after whitespace inside a quoted value that the cut closes stays readable, and that key is the whole run of word characters and `-` that holds the credential word, so text stuck to it is shown (`password="abc hunter2_token: xyz"` gives `password="***" hunter2_token: ***"`, where the redaction before gave `password="***"`; the value after the key is redacted). Every other property of the rule is unchanged: a quoted value that closes at its own quote, or runs unterminated to the end of the text with no credential after it, is redacted whole; the text is cut to 1 MiB before the redaction and the redaction does not throw on a quoted value that long; the result is one line within the bound.

#### Scenario: An unterminated quote in front of a one-line credential
- **WHEN** the text is `token="zzz` and `password="S9SECRET"` on two lines
- **THEN** the result is `token="***" password="***"`: neither `zzz` nor `S9SECRET` is in it

#### Scenario: A quoted value that holds a credential key is redacted whole
- **WHEN** the text is `password="my token=ABC done" end`
- **THEN** the result is `password="***" end`: neither `ABC` nor `done` is in it

#### Scenario: An unterminated quote that holds a credential key is redacted to the end
- **WHEN** the text is `password="my pass phrase api-key=abc def`
- **THEN** the result is `password="***"`

#### Scenario: A closed quoted value keeps the text around it
- **WHEN** the text is `password="a b c" token="d e" end`
- **THEN** the result is `password="***" token="***" end`

#### Scenario: Text stuck to a credential word inside an old quoted value is shown
- **WHEN** the text is `password="abc hunter2_token: xyz"`
- **THEN** the result is `password="***" hunter2_token: ***"`: the credential word and the text stuck to it (`hunter2_`) are readable, the value after it (`xyz`) is not, and `abc` is not

#### Scenario: A very large unterminated quoted value does not throw
- **WHEN** the text is `token="` followed by 1,048,000 characters with no closing quote
- **THEN** the call returns `token="***"` and does not throw
