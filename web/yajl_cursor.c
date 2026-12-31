// The pinned YAJL parser passes &bytesConsumed to its lexer. This is the
// only dependency on its private headers. Recheck yajl_do_parse on upgrades.
// Called synchronously in start_map/start_array, after the opening token.
// Leave the matching close for YAJL so both parser stacks stay balanced.
#include "yajl_parser.h"

int vif_yajl_advance(yajl_handle parser, const char *chunk, size_t length,
                     size_t from, size_t to, int array) {
    if (!from || from >= to || to >= length || parser->bytesConsumed != from ||
        chunk[from - 1] != (array ? '[' : '{') || chunk[to] != (array ? ']' : '}'))
        return 0;
    parser->bytesConsumed = to;
    return 1;
}
