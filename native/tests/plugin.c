#include "fdm_preview.h"
#include <assert.h>
#include <string.h>

int main(void) {
    FdmPreview *ctx = fdm_create();
    assert(ctx);
    const char *code = "M83\nT7\nG0 Z0.2\nG1 X10 E1";
    assert(ctx && fdm_load(ctx, (const uint8_t *)code, strlen(code), NULL));
    assert(!fdm_load(ctx, NULL, 5, NULL));
    assert(strstr(fdm_error(), "buffer"));
    uint8_t tool;
    assert(fdm_layer_count(ctx) == 1 && fdm_tools(ctx, &tool, 1) == 1 && tool == 7);
    assert(fdm_clear(ctx));
    const double path[] = {0, 0, .2, 5, 0, .2, 5, 5, .2};
    assert(fdm_push_path(ctx, path, 3, .45, .2, 1, FDM_WALL, 0));
    uint8_t image[129 * 96 * 4];
    assert(!fdm_render(ctx, 129, 96, NULL, image, sizeof image - 1));
    assert(!fdm_render(ctx, 129, 96, "{", image, sizeof image));
    assert(fdm_render(ctx, 129, 96, "{\"materials\":[{\"preset\":\"silk\"}]}",
                      image, sizeof image));
    size_t covered = 0;
    for (size_t i = 3; i < sizeof image; i += 4)
        covered += image[i] != 0;
    assert(covered > 0 && covered < sizeof image / 4);
    fdm_destroy(ctx);
    return 0;
}
