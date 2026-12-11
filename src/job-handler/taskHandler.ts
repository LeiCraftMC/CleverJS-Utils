import { Ref } from "ptr.js";
import { QuickSort } from "../quick-sort";
import { DataUtils } from "../dataUtils";
import { Deferred } from "../async-utils/deferred";
import { Optional } from "../types";



export class TaskHandler<
    FNRegistry extends Record<string, TaskHandler.TaskFn>,
    StorageDriver extends TaskHandler.AbstractStorageDriver<TaskData, AdditionalMeta>,
    TaskData extends TaskHandler.BaseTaskData<AdditionalMeta>,
    AdditionalMeta extends Record<string, any>,
> {

    protected processing = false;
    protected processingWait = new Deferred<void>().resolve();

    protected isPaused = new Ref<boolean>(false);
    protected pendingTasks: TaskData[] = [];

    protected readonly storage: StorageDriver;

    protected readonly tasks: FNRegistry;

    constructor(
        protected readonly settings: TaskHandler.Settings<TaskData, AdditionalMeta, StorageDriver>,
        tasks: FNRegistry | Array<FNRegistry[keyof FNRegistry]> | TaskHandler.TaskFNRegistry<FNRegistry>
    ) {
        this.storage = settings.storage;
        this.settings.defaultLogger = this.settings.defaultLogger || console;

        if (tasks instanceof TaskHandler.TaskFNRegistry) {
            this.tasks = tasks['registry'];
        } else if (tasks instanceof Array) {
            this.tasks = DataUtils.arrayToDict(tasks, 'fn_name') as any as FNRegistry;
        } else {
            this.tasks = tasks;
        }
    }

    async enqueueTask<Fn extends keyof FNRegistry>(fn: Fn, args: Parameters<FNRegistry[Fn]>[0], additionalMeta: AdditionalMeta, execOpts?: TaskHandler.TaskExecOptions): Promise<number> {

        const meta = additionalMeta;
        const taskToSave = {
            ...meta,
            fn: fn as string,
            args,
            execOptions: execOpts || null,
            status: 'pending',
            created_at: Date.now(),
            finished_at: null,
            result: null,
            message: null
        } as any as Omit<TaskData, 'id'>;

        const id = await this.storage.createTask(taskToSave);

        const task = await this.storage.loadTask(id);
        if (task) {
            this.pendingTasks.push(task);
        }

        // Not awaited: the caller only waits until the task is stored. Without the catch, a storage
        // call failing during the run would be an unhandled rejection.
        this.processQueue().catch((error) => {
            this.settings.defaultLogger!.error('Task queue processing failed.', error);
        });
        return id;
    }

    async getTask(id: number): Promise<TaskData | null> {
        return await this.storage.loadTask(id);
    }

    private async loadPausedOrPendingTasks(): Promise<Array<TaskData>> {
        const tasks = await this.storage.loadPausedOrPendingTasks();

        // sort so that older tasks are processed first
        return QuickSort.sort(tasks, (base, compare) => {
            return base.created_at - compare.created_at;
        }, true)
    }

    async processQueue() {
        if (this.processing || this.isPaused.getV()) return
        this.processing = true;
        this.processingWait = new Deferred<void>();

        try {
            if (this.pendingTasks.length === 0) {
                const pending = await this.loadPausedOrPendingTasks();
                this.pendingTasks.push(...pending);
            }

            while (!this.isPaused.getV() && this.pendingTasks.length > 0) {
                const nextTask = this.pendingTasks.shift();
                if (!nextTask) continue;
                try {
                    await this.runTask(nextTask);
                } catch (error) {
                    // runTask() handles errors of the task itself, so this is usually a failed storage
                    // call. The task keeps its stored status; the next tasks still run.
                    this.settings.defaultLogger!.error(`Task ID ${nextTask.id} could not be processed; it keeps its stored status.`, error);
                }
            }
        } finally {
            this.processing = false;
            this.processingWait.resolve();
        }
    }

    protected async runTask(task: TaskData) {
        const defaultLogger = this.settings.defaultLogger!;
        const fn = this.tasks[task.fn];

        if (!fn) {
            // E.g. a task stored by an older version whose function was renamed or removed. Left
            // pending, it would be loaded and skipped again on every queue run.
            defaultLogger.warn(`Task function "${task.fn}" not registered.`);
            task.status = 'failed';
            task.finished_at = Date.now();
            task.result = null;
            task.message = `Task function "${task.fn}" is not registered.`;
            await this.storage.updateTask(task);
            return;
        }

        // "paused": a step-based task continues from its saved state. "running": the process
        // stopped while the task ran (see Settings.storeRunningStatus).
        const storedStatus = task.status;

        task.status = 'running';
        if (this.settings.storeRunningStatus) {
            await this.storage.updateTask(task);
        }

        let logger: TaskHandler.TaskLoggerLike = defaultLogger;
        if (task.execOptions?.storeLogs) {
            if (!this.settings.persistentLogger) {
                defaultLogger.warn(`Task ID ${task.id} should store its logs, but no persistentLogger is configured; using the default logger.`);
            } else {
                try {
                    logger = new this.settings.persistentLogger(task.id);
                } catch (error) {
                    defaultLogger.error(`Task ID ${task.id}: creating the persistent logger failed; using the default logger.`, error);
                }
            }
        }

        try {
            try {
                if (fn.isStepBased) {

                    let state: TaskHandler.TempPausedTaskState = { data: {}, nextStepToExecute: 0 };
                    let hasSavedState = false;

                    if (storedStatus === 'paused' || storedStatus === 'running') {
                        const savedState = await this.storage.loadPausedTaskState(task.id);
                        if (savedState) {
                            state = savedState;
                            hasSavedState = true;
                            logger.info(`Resuming ${storedStatus === 'paused' ? 'paused' : 'interrupted'} task ID ${task.id} from step ${savedState.nextStepToExecute}...`);
                        } else if (storedStatus === 'paused') {
                            throw new Error(`Paused state for task ID ${task.id} not found.`);
                        }
                    }

                    if (storedStatus === 'running' && !hasSavedState) {
                        logger.warn(`Task ID ${task.id} was interrupted while running; starting it again.`);
                    }

                    const result = await (fn as TaskHandler.StepBasedTaskFn)(task.args, logger, state, this.isPaused);

                    if (result.paused) {
                        task.status = 'paused';
                        await this.storage.savePausedTaskState(task.id, state);
                        logger.info(`Task ID ${task.id} paused at step ${state.nextStepToExecute}.`);
                    } else {
                        if (hasSavedState) {
                            await this.storage.deletePausedTaskState(task.id);
                        }
                        task.status = result.success ? 'completed' : 'failed';
                        task.finished_at = Date.now();
                        task.result = result.success ? result.data : null;
                        task.message = result.message || null;
                    }

                } else {
                    if (storedStatus === 'running') {
                        logger.warn(`Task ID ${task.id} was interrupted while running; starting it again.`);
                    }

                    const result = await fn(task.args, logger);
                    task.status = result.success ? 'completed' : 'failed';
                    task.finished_at = Date.now();
                    task.result = result.success ? result.data : null;
                    task.message = result.message || null;

                }
            } catch (error) {
                task.status = 'failed';
                task.finished_at = Date.now();
                task.result = null;
                task.message = null;
                logger.error('Task execution failed.', error);
            }

            await this.storage.updateTask(task);
        } finally {
            // Closed even when storing the result failed, so the log file isn't left open.
            if ('type' in logger && logger.type === 'persistent') {
                try {
                    await logger.close();
                } catch (error) {
                    defaultLogger.error(`Task ID ${task.id}: closing the persistent logger failed.`, error);
                }
            }
        }
    }

    async deleteOldCompletedTasks(thresholdInHours: number) {
        const thresholdTime = Date.now() - thresholdInHours * 3600 * 1000;
        const tasks = await this.storage.loadFinishedTasksWithAutoDelete();

        for (const task of tasks) {
            if (task.finished_at && task.finished_at < thresholdTime) {
                await this.storage.deleteTask(task.id);
            }
        }
    }

    async stopProcessing() {
        this.isPaused.setV(true);
        await this.processingWait;
    }

    async resumeProcessing() {
        if (!this.isPaused.getV()) return;
        this.isPaused.setV(false);
        await this.processQueue();
    }

}

export namespace TaskHandler {

    export interface BasicTaskLoggerLike {
        debug(...args: any[]): void;
        info(...args: any[]): void;
        warn(...args: any[]): void;
        error(...args: any[]): void;
    }

    export interface PersistentTaskLoggerLike extends BasicTaskLoggerLike {
        readonly type: 'persistent';
        close(): Promise<void>;
    }

    export interface PersistentTaskLoggerConstructorLike {
        new (taskID: number): PersistentTaskLoggerLike;
    }

    export type TaskLoggerLike = BasicTaskLoggerLike | PersistentTaskLoggerLike

    export interface TaskErrorResult {
        success: false;
        message: string;
    }
    export interface TaskSuccessResult<T> {
        success: true;
        message?: string;
        data?: T;
    }

    export type TaskReturn<T> = TaskSuccessResult<T> | TaskErrorResult;

    export type StepBasedTaskReturn = (Optional<TaskSuccessResult<any>, "data"> | TaskErrorResult) & {
        paused?: boolean;
    }

    export interface AbstractTaskFn {
        (args: any, logger: BasicTaskLoggerLike, ...args2: any): Promise<TaskReturn<any>>
    }

    export interface TaskFn extends AbstractTaskFn {
        fn_name: string;
        isStepBased?: boolean;
    }

    export interface BasicTaskFn {
        (args: any, logger: BasicTaskLoggerLike): Promise<TaskReturn<any>>;
    }

    export const BasicTaskFn = function (name: string, fn: BasicTaskFn) {
        return Object.assign(fn, {
            fn_name: name
        });
    } as any as {
        new <Name extends string, FN extends BasicTaskFn>(name: Name, fn: FN): FN & {
            fn_name: Name
        };
    }

    export interface StepBasedTaskFn<Payload = any, StateData extends Record<string, any> = any> {
        (args: Payload, logger: BasicTaskLoggerLike, state: TempPausedTaskState<StateData>, isPaused: Ref<boolean>): Promise<StepBasedTaskReturn>;
    }

    export interface SubTaskStepFn<Payload = any, StateData extends Record<string, any> = any> {
        (args: Payload, logger: BasicTaskLoggerLike, state: StateData, isPaused: Ref<boolean>): Promise<StepBasedTaskReturn>;
    }

    type StepBasedTaskFnInstance<Name extends string, RootFN extends SubTaskStepFn> = StepBasedTaskFn<Parameters<RootFN>[0], Parameters<RootFN>[2]> & {
        fn_name: Name;
        isStepBased: true
        addStep(description: string, stepFn: SubTaskStepFn<Parameters<RootFN>[0], Parameters<RootFN>[2]>): StepBasedTaskFnInstance<Name, RootFN>;
    };

    export const StepBasedTaskFn = function (name: string, rootStepFN: SubTaskStepFn) {

        const steps: Array<{
            description: string;
            fn: SubTaskStepFn;
            pausable?: boolean;
        }> = [{
            description: "Initial Step",
            fn: rootStepFN
        }];

        const fn = async function (args: any, logger: BasicTaskLoggerLike, state: TempPausedTaskState<any>, isPaused: Ref<boolean>): Promise<StepBasedTaskReturn> {

            const startingStep = state?.nextStepToExecute || 0;

            for (let i = startingStep; i < steps.length; i++) {

                state.nextStepToExecute = i;

                if (isPaused.getV()) {
                    return { success: true, paused: true };
                }

                const step = steps[i];
                logger.info(`Executing: ${step.description}`);

                const stepResult = await step.fn(args, logger, state.data, isPaused);
                if (!stepResult.success) {
                    return stepResult;
                }

                if (stepResult.paused) {
                    // dont update nextStepToExecute, so we can resume here
                    return { success: true, paused: true };
                }

                const isLast = i === (steps.length - 1);
                if (isLast) {
                    return { success: true, paused: false };
                }
            }

            return { success: true, data: null, paused: false };
        }

        fn.addStep = function (description: string, stepFn: SubTaskStepFn) {
            steps.push({ description, fn: stepFn });
            return fn;
        }

        fn.fn_name = name;
        fn.isStepBased = true;

        return fn;
    } as any as {
        new <Name extends string, RootFN extends SubTaskStepFn>(name: Name, rootStepFN: RootFN): StepBasedTaskFnInstance<Name, RootFN>;
    }



    export class TaskFNRegistry<Registry extends {}> {

        constructor(
            protected readonly registry: Registry = {} as Registry
        ) { }

        public register<Name extends string, FN extends BasicTaskFn>(name: Name, fn: FN): TaskFNRegistry<Registry & {
            [K in Name]: FN & { fn_name: Name }
        }>;
        // public register<Name extends string, RootFN extends BasicTaskFn>(name: Name, rootFn: RootFN, stepBased: boolean): TaskFNRegistry<Registry & {
        //     [K in Name]: StepBasedTaskFn<Parameters<RootFN>[0]> & {
        //         fn_name: Name,
        //         isStepBased: true
        //     }
        // }>;
        public register<Name extends string, FN extends TaskFn>(fn: FN): TaskFNRegistry<Registry & {
            [K in FN["fn_name"]]: FN
        }>;

        public register<Name extends string, FN extends TaskFn>(nameOrFN: Name | FN, fn?: FN) {

            if ((typeof nameOrFN === "function" || typeof nameOrFN === "object") && ("fn_name" in nameOrFN)) {

                (this.registry as any)[nameOrFN["fn_name"]] = nameOrFN;

            } else if (fn) {

                return this.register(new BasicTaskFn(nameOrFN as Name, fn));

            } else {
                throw new Error("Invalid arguments to register method.");
            }
            return this;
        }

    }


    export interface TaskExecOptions {
        autoDelete?: boolean;
        storeLogs?: boolean;
    }

    export type BaseTaskData<AdditionalMeta extends Record<string, any>> = AdditionalMeta & {
        id: number;
        fn: string;
        args: Record<string, any>;
        status: 'pending' | 'running' | 'paused' | 'completed' | 'failed';
        execOptions: TaskExecOptions | null;
        created_at: number;
        finished_at: number | null;
        result: Record<string, any> | null;
        message: string | null;
    }

    export interface TempPausedTaskState<T extends Record<string, any> = Record<string, any>> {
        data: T;
        nextStepToExecute: number;
    }

    export abstract class AbstractStorageDriver<TaskData extends BaseTaskData<AdditionalMeta>, AdditionalMeta extends Record<string, any>> {

        abstract loadTask(id: number): Promise<TaskData | null>;
        abstract loadPausedOrPendingTasks(): Promise<Array<TaskData>>;
        abstract loadFinishedTasksWithAutoDelete(): Promise<Array<TaskData>>;
        abstract createTask(data: Omit<TaskData, 'id'>): Promise<number>;
        abstract updateTask(data: TaskData): Promise<void>;
        abstract deleteTask(id: number): Promise<void>;

        abstract savePausedTaskState(taskID: number, pausedState: TempPausedTaskState): Promise<void>;
        abstract loadPausedTaskState(taskID: number): Promise<TempPausedTaskState | null>;
        abstract deletePausedTaskState(taskID: number): Promise<void>;
    }

    export interface Settings<TaskData extends BaseTaskData<AdditionalMeta>, AdditionalMeta extends Record<string, any>, StorageDriver extends AbstractStorageDriver<TaskData, AdditionalMeta>> {
        storage: StorageDriver;
        defaultLogger?: BasicTaskLoggerLike;
        persistentLogger?: PersistentTaskLoggerConstructorLike;
        /**
         * Store the "running" status before a task starts, so that `getTask()` and the storage can
         * tell a running task from a queued one. Off by default: the stored status then goes from
         * "pending" straight to "completed" or "failed".
         *
         * When enabled, `loadPausedOrPendingTasks()` must also return tasks stored as "running".
         * After a restart those are the tasks the process stopped while they ran: they run again,
         * and a step-based task continues from its last saved pause.
         */
        storeRunningStatus?: boolean;
    }


}