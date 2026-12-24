export const testOrigin: string;
export function fixtureEnvironment(stateDirectory: string): NodeJS.ProcessEnv;
export function removeTestDirectory(path: string): Promise<void>;
export function allocateTestPort(): Promise<number>;
