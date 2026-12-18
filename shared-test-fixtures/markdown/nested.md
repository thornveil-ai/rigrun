# Nested Structure Fixtures

## Deeply Nested Unordered Lists

- Level 1 item A
  - Level 2 item A.1
    - Level 3 item A.1.a
      - Level 4 item A.1.a.i
      - Level 4 item A.1.a.ii
    - Level 3 item A.1.b
  - Level 2 item A.2
- Level 1 item B
  - Level 2 item B.1
    - Level 3 item B.1.a
      - Level 4 item B.1.a.i

## Deeply Nested Ordered Lists

1. First top-level item
   1. First sub-item
      1. First sub-sub-item
         1. First sub-sub-sub-item
         2. Second sub-sub-sub-item
      2. Second sub-sub-item
   2. Second sub-item
2. Second top-level item
   1. Only sub-item
      1. Nested further
         1. Even deeper

## Mixed List Types

1. Ordered item one
   - Unordered child A
   - Unordered child B
     1. Back to ordered
     2. Still ordered
        - Unordered again
2. Ordered item two
   - Unordered child
     1. Ordered grandchild
        - Unordered great-grandchild

## Nested Blockquotes

> First level of quoting.
>
> > Second level of quoting.
> >
> > > Third level of quoting.
> > >
> > > This is deeply nested.
> >
> > Back to second level.
>
> Back to first level.

## Blockquote Containing a List

> Here is a blockquote with a list inside:
>
> - First item in the blockquote
> - Second item in the blockquote
>   - Nested item in the blockquote
> - Third item
>
> 1. Ordered item one
> 2. Ordered item two

## List Containing a Blockquote

- Regular list item

- List item with a blockquote below:

  > This blockquote is inside a list item.
  > It can span multiple lines.

- Another regular list item

  > Another blockquote inside a list item.
  >
  > With multiple paragraphs.

## Nested Code Blocks Inside Lists

- Item with inline code: `const x = 42;`

- Item with a code block:

  ```python
  def hello():
      print("Hello from inside a list!")
  ```

- Another item

  1. Ordered sub-item with code:

     ```go
     func main() {
         fmt.Println("Nested code in nested list")
     }
     ```

  2. Second ordered sub-item

- Final item with indented code:

      This is an indented code block
      inside a list item.
      It has multiple lines.
