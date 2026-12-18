#ifndef FDM_PREVIEW_H
#define FDM_PREVIEW_H
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef struct FdmPreview FdmPreview;
enum FdmFeature {
    FDM_OTHER, FDM_WALL, FDM_SKIN, FDM_SUPPORT, FDM_TOWER, FDM_BRIM
};

/* Use each handle serially. All inputs are borrowed for one call only.
   Fallible operations return 1 on success and 0 on error. */
FdmPreview *fdm_create(void);
void fdm_destroy(FdmPreview *ctx);
/* Thread-local UTF-8 message valid until the next error on this thread. */
const char *fdm_error(void);
/* Replace the model on success. plate is NULL or a UTF-8 ZIP entry name. */
int fdm_load(FdmPreview *ctx, const uint8_t *bytes, size_t len, const char *plate);
/* Preview slicing. settings is NULL for defaults or UTF-8 JSON.
   filename selects STL, OBJ, optional STEP or 3MF. xyz has nine doubles per triangle. */
int fdm_slice_file(FdmPreview *ctx, const uint8_t *bytes, size_t len,
                   const char *filename, const char *settings);
int fdm_slice_obj(FdmPreview *ctx, const uint8_t *obj, size_t len,
                  const uint8_t *mtl, size_t mtl_len, const char *settings);
int fdm_slice_mesh(FdmPreview *ctx, const double *xyz, size_t triangles,
                   const char *settings);
int fdm_clear(FdmPreview *ctx);
/* xyz contains count consecutive XYZ triples in mm. Layer indices start at 0. */
int fdm_push_path(FdmPreview *ctx, const double *xyz, size_t count,
                  double width, double height, uint8_t tool, int feature, size_t layer);
size_t fdm_layer_count(const FdmPreview *ctx);
/* Query the physical tool IDs in material order. Returns required capacity.
   Pass NULL and 0 for a size query. */
size_t fdm_tools(const FdmPreview *ctx, uint8_t *tools, size_t capacity);
/* view_json is NULL or a UTF-8 View object. width and height override JSON.
   Provide at least width * height * 4 writable bytes for straight RGBA8. */
int fdm_render(FdmPreview *ctx, uint32_t width, uint32_t height,
               const char *view_json, uint8_t *rgba, size_t capacity);
#if defined(__unix__) || defined(__APPLE__)
/* Read one FDMSEC01 stream from a valid borrowed descriptor, advancing its
   offset. view_json is NULL for defaults or a UTF-8 View object.
   output is a native path for a new PNG file. Existing files are preserved. */
int fdm_render_sections_png(int fd, const char *view_json, const char *output);
#endif
#ifdef __cplusplus
}
#endif
#endif
