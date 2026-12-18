#include <BRepMesh_IncrementalMesh.hxx>
#include <BRep_Tool.hxx>
#include <STEPControl_Reader.hxx>
#include <TopExp_Explorer.hxx>
#include <TopoDS.hxx>
#include <sstream>

// Keep OCCT handles and exceptions on the C++ side of the boundary.
extern "C" bool read_step_mesh(const char *data, size_t length, void *context,
                               bool (*emit)(void *, const double *)) noexcept {
    try {
        std::istringstream input(std::string(data, length));
        STEPControl_Reader reader;
        if (reader.ReadStream("model.step", input) != IFSelect_RetDone ||
            !reader.TransferRoots())
            return false;
        auto shape = reader.OneShape();
        BRepMesh_IncrementalMesh mesh(shape, 0.03, false, 0.3);
        if (!mesh.IsDone()) return false;
        for (TopExp_Explorer it(shape, TopAbs_FACE); it.More(); it.Next()) {
            const auto &face = TopoDS::Face(it.Current());
            TopLoc_Location location;
            auto tris = BRep_Tool::Triangulation(face, location);
            if (tris.IsNull()) return false;
            for (int i = 1; i <= tris->NbTriangles(); ++i) {
                int ids[3];
                tris->Triangle(i).Get(ids[0], ids[1], ids[2]);
                if (face.Orientation() == TopAbs_REVERSED) std::swap(ids[1], ids[2]);
                double xyz[9];
                for (int j = 0; j < 3; ++j) {
                    auto p = tris->Node(ids[j]).Transformed(location.Transformation());
                    p.Coord(xyz[3*j], xyz[3*j+1], xyz[3*j+2]);
                }
                if (!emit(context, xyz)) return false;
            }
        }
        return true;
    } catch (...) {
        return false;
    }
}
