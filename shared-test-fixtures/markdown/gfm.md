# GitHub Flavored Markdown Features

## Tables

### Basic Table

| Name       | Type     | Default |
|------------|----------|---------|
| model      | string   | claude  |
| max_tokens | integer  | 4096    |
| stream     | boolean  | true    |
| temperature| float    | 0.7     |

### Table with Alignment

| Left Aligned | Center Aligned | Right Aligned |
|:-------------|:--------------:|--------------:|
| row 1 col 1  | row 1 col 2    |       $12.99  |
| row 2 col 1  | row 2 col 2    |      $199.00  |
| row 3 col 1  | row 3 col 2    |    $1,499.50  |
| totals       | -              |    $1,711.49  |

### Table with Inline Formatting

| Feature        | Status   | Notes                          |
|----------------|----------|--------------------------------|
| **Markdown**   | Done     | Full CommonMark + GFM          |
| *LaTeX*        | Done     | KaTeX rendering                |
| `Code blocks`  | Done     | 14 languages                   |
| ~~Removed~~    | Dropped  | Was experimental               |

## Task Lists

- [x] Implement markdown parser
- [x] Add syntax highlighting
- [ ] Add LaTeX rendering
- [ ] Add citation support
  - [x] Parse citation references
  - [ ] Render citation popups
  - [ ] Handle missing citations

## Strikethrough

This feature was ~~removed in v2~~ restored in v3.

The ~~old API~~ has been replaced with the **new API**.

## Autolinks

Visit https://rigrun.com for more information.

Email us at support@rigrun.com for help.

The docs are at https://docs.rigrun.com/api/v1/reference.

## Footnotes

RigRun uses AES-256-GCM for encryption[^1] with PBKDF2 key derivation[^2].

The token counting pipeline supports both cl100k_base and o200k_base encodings[^3].

[^1]: AES-256-GCM provides authenticated encryption with 256-bit keys.
[^2]: PBKDF2 with 600,000 iterations and SHA-256, following OWASP 2024 recommendations.
[^3]: cl100k_base is used by GPT-4, o200k_base is used by GPT-4o and later models.
