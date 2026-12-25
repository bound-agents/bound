import { expect, it } from "bun:test";

it("imports the build script without starting a build", () => {
	const result = Bun.spawnSync([
		process.execPath,
		"-e",
		`// Stop an accidental build at its first log, before it spawns anything.
		console.log = (message) => { throw new Error(message); };
		await import(${JSON.stringify(import.meta.resolve("../build.ts"))});`,
	]);
	expect(result.stderr.toString()).toBe("");
	expect(result.exitCode).toBe(0);
});
