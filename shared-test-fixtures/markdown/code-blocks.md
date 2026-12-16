# Code Block Fixtures

## Fenced Code Blocks with Language Tags

### Python

```python
def calculate_pressure(depth: float, mud_weight: float) -> float:
    """Calculate hydrostatic pressure in psi."""
    return 0.052 * mud_weight * depth
```

### JavaScript

```javascript
async function fetchWellData(wellId) {
  const response = await fetch(`/api/wells/${wellId}`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}
```

### Go

```go
func (s *Server) HandleMessage(w http.ResponseWriter, r *http.Request) {
    var req SendMessageRequest
    if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
        http.Error(w, err.Error(), http.StatusBadRequest)
        return
    }
    defer r.Body.Close()
}
```

### Rust

```rust
fn tokenize(input: &str) -> Result<Vec<Token>, TokenError> {
    let mut tokens = Vec::new();
    for (i, ch) in input.char_indices() {
        match ch {
            '(' | ')' => tokens.push(Token::Paren(ch)),
            '"' => tokens.push(parse_string(&input[i..])?),
            _ => continue,
        }
    }
    Ok(tokens)
}
```

### SQL

```sql
SELECT w.well_name, AVG(r.pressure) as avg_pressure
FROM wells w
JOIN readings r ON w.id = r.well_id
WHERE r.timestamp >= NOW() - INTERVAL '24 hours'
GROUP BY w.well_name
HAVING AVG(r.pressure) > 5000
ORDER BY avg_pressure DESC;
```

### Bash

```bash
#!/bin/bash
for file in /data/logs/*.csv; do
  line_count=$(wc -l < "$file")
  echo "Processing $file ($line_count lines)"
  awk -F',' '{sum+=$3} END {print "Average:", sum/NR}' "$file"
done
```

### YAML

```yaml
server:
  host: 0.0.0.0
  port: 8080
  tls:
    cert_file: /etc/ssl/cert.pem
    key_file: /etc/ssl/key.pem
```

### JSON

```json
{
  "id": "conv_abc123",
  "model": "claude-opus-4-5-20251101",
  "messages": [
    {"role": "user", "content": "Hello"},
    {"role": "assistant", "content": "Hi there!"}
  ]
}
```

## Inline Code

Use `console.log()` for debugging in JavaScript. In Python, prefer `print()` or the `logging` module. The Go equivalent is `fmt.Println()`.

Reference a type like `SendMessageRequest` or a constant like `MAX_RETRIES = 3`.

## Indented Code Block

The following is an indented code block (4 spaces):

    SELECT * FROM users
    WHERE active = true
    ORDER BY created_at DESC
    LIMIT 10;

## Code Block Without Language

```
This is a code block without any language specified.
It should be rendered as plain monospaced text.
No syntax highlighting should be applied.
```
