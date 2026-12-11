import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { TaskHandler } from "../src/job-handler/taskHandler";

type Meta = { testMeta?: string };
type TaskData = TaskHandler.BaseTaskData<Meta>;

/** In-memory storage that records every status write and can be told to fail writes. */
class RecordingStorage extends TaskHandler.AbstractStorageDriver<TaskData, Meta> {

    private nextId = 0;
    private readonly tasks = new Map<number, TaskData>();
    private readonly states = new Map<number, TaskHandler.TempPausedTaskState>();

    readonly statusWrites: Array<{ id: number; status: TaskData["status"] }> = [];
    readonly failUpdatesFor = new Set<number>();

    /** @param loadRunning return tasks stored as "running" too, as `storeRunningStatus` requires */
    constructor(private readonly loadRunning = false) {
        super();
    }

    async createTask(data: Omit<TaskData, "id">) {
        const id = ++this.nextId;
        this.tasks.set(id, structuredClone({ ...data, id } as TaskData));
        return id;
    }
    async loadTask(id: number) {
        const task = this.tasks.get(id);
        return task ? structuredClone(task) : null;
    }
    async updateTask(data: TaskData) {
        if (this.failUpdatesFor.has(data.id)) {
            throw new Error(`storage unavailable (task ${data.id})`);
        }
        this.statusWrites.push({ id: data.id, status: data.status });
        this.tasks.set(data.id, structuredClone(data));
    }
    async deleteTask(id: number) {
        this.tasks.delete(id);
    }
    async loadPausedOrPendingTasks() {
        const statuses: Array<TaskData["status"]> = this.loadRunning ? ["pending", "paused", "running"] : ["pending", "paused"];
        return Array.from(this.tasks.values()).filter((t) => statuses.includes(t.status)).map((t) => structuredClone(t));
    }
    async loadFinishedTasksWithAutoDelete() {
        return [];
    }
    async savePausedTaskState(id: number, state: TaskHandler.TempPausedTaskState) {
        this.states.set(id, structuredClone(state));
    }
    async loadPausedTaskState(id: number) {
        const state = this.states.get(id);
        return state ? structuredClone(state) : null;
    }
    async deletePausedTaskState(id: number) {
        this.states.delete(id);
    }

    writesFor(id: number) {
        return this.statusWrites.filter((w) => w.id === id).map((w) => w.status);
    }
}

const createLogger = () => {
    const lines: Array<{ level: string; text: string }> = [];
    const log = (level: string) => (...args: any[]) => {
        lines.push({ level, text: args.map(String).join(" ") });
    };
    const logger: TaskHandler.BasicTaskLoggerLike = { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") };
    return { lines, logger };
};

const storedTask = (fn: string, status: TaskData["status"] = "pending", execOptions: TaskHandler.TaskExecOptions | null = null): Omit<TaskData, "id"> => ({
    fn,
    args: {},
    status,
    execOptions,
    created_at: Date.now(),
    finished_at: null,
    result: null,
    message: null,
});

const waitFor = async (predicate: () => Promise<boolean>, timeoutMs = 1000, stepMs = 5) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (await predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, stepMs));
    }
    throw new Error("Timed out waiting for condition");
};

/** Steps a step-based task executed, in order. */
const executedSteps: string[] = [];
/** The storage of the current test, for tasks that look at it while they run. */
let currentStorage: RecordingStorage;
let statusWritesDuringRun: Array<TaskData["status"]> = [];

const stepTask = new TaskHandler.StepBasedTaskFn("stepTask", async () => {
    executedSteps.push("root");
    return { success: true };
})
    .addStep("first", async () => {
        executedSteps.push("first");
        return { success: true };
    })
    .addStep("second", async () => {
        executedSteps.push("second");
        return { success: true };
    });

const registry = new TaskHandler.TaskFNRegistry()
    .register("ok", async () => {
        return { success: true, data: null };
    })
    .register("observe", async () => {
        statusWritesDuringRun = currentStorage.statusWrites.map((w) => w.status);
        return { success: true, data: null };
    })
    .register(stepTask);

describe("TaskHandler robustness", () => {

    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
        unhandledRejections.push(reason);
    };

    beforeEach(() => {
        unhandledRejections.length = 0;
        executedSteps.length = 0;
        statusWritesDuringRun = [];
        process.on("unhandledRejection", onUnhandledRejection);
    });

    afterEach(() => {
        process.off("unhandledRejection", onUnhandledRejection);
    });

    test("a failing status write is logged instead of rejecting unhandled, and the next task still runs", async () => {
        const storage = new RecordingStorage();
        const { lines, logger } = createLogger();
        const handler = new TaskHandler({ storage, defaultLogger: logger }, registry);

        storage.failUpdatesFor.add(1);
        const failingId = await handler.enqueueTask("ok", undefined, {});
        const nextId = await handler.enqueueTask("ok", undefined, {});
        expect(failingId).toBe(1);

        await waitFor(async () => (await storage.loadTask(nextId))?.status === "completed");
        await Bun.sleep(10);

        expect(unhandledRejections).toEqual([]);
        expect((await storage.loadTask(failingId))?.status).toBe("pending");
        expect(lines.some((l) => l.level === "error" && l.text.includes(`Task ID ${failingId} could not be processed`))).toBe(true);
    });

    test("a task whose function is not registered is marked failed once", async () => {
        const storage = new RecordingStorage();
        const { lines, logger } = createLogger();
        const handler = new TaskHandler({ storage, defaultLogger: logger }, registry);
        const id = await storage.createTask(storedTask("removedTask"));

        await handler.processQueue();

        const stored = await storage.loadTask(id);
        expect(stored?.status).toBe("failed");
        expect(stored?.finished_at).toBeNumber();
        expect(stored?.message).toBe('Task function "removedTask" is not registered.');

        await handler.processQueue();

        expect(storage.writesFor(id)).toEqual(["failed"]);
        expect(lines.filter((l) => l.text.includes("removedTask")).length).toBe(1);
    });

    test("storeLogs without a persistentLogger falls back to the default logger", async () => {
        const storage = new RecordingStorage();
        const { lines, logger } = createLogger();
        const handler = new TaskHandler({ storage, defaultLogger: logger }, registry);
        const id = await storage.createTask(storedTask("ok", "pending", { storeLogs: true }));

        await handler.processQueue();

        expect((await storage.loadTask(id))?.status).toBe("completed");
        expect(lines.some((l) => l.level === "warn" && l.text.includes("no persistentLogger is configured"))).toBe(true);
    });

    test("a persistent logger that can't be created doesn't stop the task", async () => {
        class BrokenLogger {
            constructor() {
                throw new Error("disk full");
            }
        }
        const storage = new RecordingStorage();
        const { lines, logger } = createLogger();
        const handler = new TaskHandler({
            storage,
            defaultLogger: logger,
            persistentLogger: BrokenLogger as unknown as TaskHandler.PersistentTaskLoggerConstructorLike,
        }, registry);
        const id = await storage.createTask(storedTask("ok", "pending", { storeLogs: true }));

        await handler.processQueue();

        expect((await storage.loadTask(id))?.status).toBe("completed");
        expect(lines.some((l) => l.level === "error" && l.text.includes("creating the persistent logger failed"))).toBe(true);
    });

    test("the persistent logger is closed even when storing the result fails", async () => {
        let closed = 0;
        class RecordingLogger implements TaskHandler.PersistentTaskLoggerLike {
            readonly type = "persistent";
            constructor(_taskID: number) { }
            debug() { }
            info() { }
            warn() { }
            error() { }
            async close() {
                closed++;
            }
        }
        const storage = new RecordingStorage();
        const { logger } = createLogger();
        const handler = new TaskHandler({ storage, defaultLogger: logger, persistentLogger: RecordingLogger }, registry);
        const id = await storage.createTask(storedTask("ok", "pending", { storeLogs: true }));
        storage.failUpdatesFor.add(id);

        await handler.processQueue();

        expect(closed).toBe(1);
    });

    test("by default only the final status is stored", async () => {
        const storage = currentStorage = new RecordingStorage();
        const { logger } = createLogger();
        const handler = new TaskHandler({ storage, defaultLogger: logger }, registry);
        const id = await storage.createTask(storedTask("observe"));

        await handler.processQueue();

        expect(statusWritesDuringRun).toEqual([]);
        expect(storage.writesFor(id)).toEqual(["completed"]);
    });

    test("storeRunningStatus stores \"running\" before the task runs", async () => {
        const storage = currentStorage = new RecordingStorage(true);
        const { logger } = createLogger();
        const handler = new TaskHandler({ storage, defaultLogger: logger, storeRunningStatus: true }, registry);
        const id = await storage.createTask(storedTask("observe"));

        await handler.processQueue();

        expect(statusWritesDuringRun).toEqual(["running"]);
        expect(storage.writesFor(id)).toEqual(["running", "completed"]);
    });

    test("an interrupted step-based task continues from its last saved pause", async () => {
        const storage = new RecordingStorage(true);
        const { lines, logger } = createLogger();
        const handler = new TaskHandler({ storage, defaultLogger: logger, storeRunningStatus: true }, registry);
        const id = await storage.createTask(storedTask("stepTask", "running"));
        await storage.savePausedTaskState(id, { nextStepToExecute: 2, data: {} });

        await handler.processQueue();

        expect(executedSteps).toEqual(["second"]);
        expect((await storage.loadTask(id))?.status).toBe("completed");
        expect(await storage.loadPausedTaskState(id)).toBeNull();
        expect(lines.some((l) => l.text.includes(`Resuming interrupted task ID ${id} from step 2`))).toBe(true);
    });

    test("an interrupted task without a saved pause starts over", async () => {
        const storage = new RecordingStorage(true);
        const { lines, logger } = createLogger();
        const handler = new TaskHandler({ storage, defaultLogger: logger, storeRunningStatus: true }, registry);
        const id = await storage.createTask(storedTask("stepTask", "running"));

        await handler.processQueue();

        expect(executedSteps).toEqual(["root", "first", "second"]);
        expect((await storage.loadTask(id))?.status).toBe("completed");
        expect(lines.some((l) => l.level === "warn" && l.text.includes(`Task ID ${id} was interrupted`))).toBe(true);
    });

    test("subclasses overriding runTask and processQueue keep working", async () => {
        // The pattern projects used to work around the issues fixed here (e.g. LAVIAC).
        class ProjectTaskHandler extends TaskHandler<(typeof registry)["registry"], RecordingStorage, TaskData, Meta> {
            protected override async runTask(task: TaskData): Promise<void> {
                if (!(task.fn in this.tasks)) {
                    await this.storage.updateTask({ ...task, status: "failed", finished_at: Date.now(), message: "unknown" });
                    return;
                }
                if (task.status !== "paused") {
                    await this.storage.updateTask({ ...task, status: "running" });
                }
                await super.runTask(task);
            }

            override async processQueue(): Promise<void> {
                try {
                    await super.processQueue();
                } catch {
                    // logged by the project
                }
            }
        }

        const storage = new RecordingStorage(true);
        const { logger } = createLogger();
        const handler = new ProjectTaskHandler({ storage, defaultLogger: logger }, registry);
        const okId = await storage.createTask(storedTask("ok"));
        const unknownId = await storage.createTask(storedTask("removedTask"));

        await handler.processQueue();

        expect(storage.writesFor(okId)).toEqual(["running", "completed"]);
        expect(storage.writesFor(unknownId)).toEqual(["failed"]);
        expect((await storage.loadTask(unknownId))?.message).toBe("unknown");
    });
});
