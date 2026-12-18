# Edge Case Fixtures

## Empty Code Block

```
```

## Empty Code Block with Language

```python
```

## Unclosed Fence

```javascript
function neverClosed() {
  console.log("This fence is never closed");


## Very Long Single Line

This is a very long line that exceeds five hundred characters and is designed to test how the renderer handles extremely long unbroken text content that might cause horizontal scrolling or wrapping issues in different viewport sizes across desktop mobile and tablet form factors and should be tested to ensure that the layout does not break when such content is encountered in real world usage scenarios where users might paste long URLs or encoded data strings or minified code or other content that does not contain natural break points for the renderer to use when determining line wrapping behavior in the display layer of the application.

## Zero-Width Characters

This text contains a zero-width space (&#x200B;) between these&#x200B;words.

This text contains a zero-width joiner (&#x200D;) here&#x200D;.

This text contains a zero-width non-joiner (&#x200C;) here&#x200C;.

## Emoji in Headings

# Hello World

## Testing 123

### Rocket Science

#### Categories: Food Drinks Fun

## Mixed Language Text

This paragraph contains English, then some Chinese: OpenAI, then Japanese: RigRun, then Korean: , then Arabic: , then Hebrew: , and back to English.

## Consecutive Headings with No Content

# First
## Second
### Third
#### Fourth
##### Fifth
###### Sixth

## Empty Paragraphs

First paragraph.



Third paragraph (there were two blank lines above, but should only produce one gap).

## Backslash Escapes

\*This is not italic\*

\*\*This is not bold\*\*

\[This is not a link\](https://example.com)

\# This is not a heading

## HTML Entities

&amp; &lt; &gt; &quot; &apos; &copy; &reg; &trade;

## Tabs vs Spaces

	This line starts with a tab.
    This line starts with four spaces.

## Trailing Whitespace

This line has trailing spaces.
This line has a hard break above.

## Only Whitespace Lines

The next line contains only spaces:

The line above had only spaces.
