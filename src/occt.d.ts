declare module "occt-import-js" {
  export default function init(options: { locateFile: () => string }): Promise<{
    ReadStepFile(
      data: Uint8Array,
      settings: {
        linearUnit: "millimeter";
        linearDeflectionType: "absolute_value";
        linearDeflection: number;
        angularDeflection: number;
      },
    ): {
      success: boolean;
      meshes: {
        attributes: { position: { array: number[] } };
        index: { array: number[] };
      }[];
    };
  }>;
}
