// Responses from different Codex and service versions may contain additional fields.
export type AgentData = Record<string, any>;
export type Timer = ReturnType<typeof setTimeout>;
export type Translator = (message: string, values?: Record<string, unknown>) => string;
