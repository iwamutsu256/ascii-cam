// This declaration file is necessary to resolve the TypeScript error TS2307.
// We are importing a specific JavaScript file from the '@vladmandic/face-api' package
// (`dist/face-api.node-cpu.js`), which does not have its own accompanying .d.ts file.
// This declaration tells TypeScript that the module at this specific path should be
// treated as if it has the same exports and types as the main '@vladmandic/face-api' module.
declare module "@vladmandic/face-api/dist/face-api.node.js" {
	export * from "@vladmandic/face-api";
}