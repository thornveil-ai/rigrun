// FINISH.md P0-298 -- THE CLIENT MOVE, PAGINATION HALF.
//
// The previous `PaginatedResponse.fromJson` read `json['data']` and
// `json['pagination']`. No RigRun route has ever answered with either key.
// Measured against the real mux:
//
//   GET /v1/conversations      -> {items, page, per_page, total, total_pages}
//   GET /api/v1/conversations  -> {items, total, next_cursor?, prev_cursor?}
//
// So the decoder threw on both spellings, and the nested `Pagination` object it
// expected describes neither. The owner ruling keeps /api/v1, whose envelope is
// `chat.PagedResult[T]` -- CURSOR paging, not page-number paging.
//
// `next_cursor` and `prev_cursor` carry `omitempty`, so they are absent rather
// than empty at the ends of the range. That is the whole reason `hasNextPage`
// is derived from the cursor's PRESENCE: with page numbers you can compute the
// end, with cursors only the server knows, and inventing a page count from
// `total` would put the client back in the business of guessing.

class PaginatedResponse<T> {
  final List<T> items;
  final int total;

  /// Opaque cursor for the next page, or null at the end of the range.
  final String? nextCursor;

  /// Opaque cursor for the previous page, or null at the start.
  final String? prevCursor;

  const PaginatedResponse({
    required this.items,
    required this.total,
    this.nextCursor,
    this.prevCursor,
  });

  bool get hasNextPage => nextCursor != null && nextCursor!.isNotEmpty;
  bool get hasPreviousPage => prevCursor != null && prevCursor!.isNotEmpty;

  factory PaginatedResponse.fromJson(
    Map<String, dynamic> json,
    T Function(Map<String, dynamic>) fromJsonT,
  ) =>
      PaginatedResponse(
        items: (json['items'] as List)
            .map((item) => fromJsonT(item as Map<String, dynamic>))
            .toList(),
        total: json['total'] as int,
        nextCursor: json['next_cursor'] as String?,
        prevCursor: json['prev_cursor'] as String?,
      );

  Map<String, dynamic> toJson(Map<String, dynamic> Function(T) toJsonT) => {
        'items': items.map((item) => toJsonT(item)).toList(),
        'total': total,
        if (nextCursor != null) 'next_cursor': nextCursor,
        if (prevCursor != null) 'prev_cursor': prevCursor,
      };
}

/// Cursor parameters for a list request, mirroring `chat.PageCursor`.
///
/// `after` and `before` are the server's own query parameter names
/// (`parseChatCursor`). `page` and `per_page` are NOT read by the /api/v1
/// conversation list; sending them is silently ignored, which is how a client
/// comes to believe it is paging while it re-reads page one forever.
class PageCursor {
  final String? after;
  final String? before;
  final int? limit;

  const PageCursor({this.after, this.before, this.limit});

  Map<String, dynamic> toQueryParameters() => {
        if (after != null) 'after': after,
        if (before != null) 'before': before,
        if (limit != null) 'limit': limit,
      };
}
