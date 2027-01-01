export class SystemSchedulers {
  registerHandler(_id: string, _fn: () => Promise<void>): void {}
}

export type EngineJobKind = string;
export function registerEngineHandler(_kind: EngineJobKind, _handler: unknown): void {}
export function registerTrackEngineHandler(_kind: EngineJobKind, _handler: unknown): void {}
