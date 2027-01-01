"use client";

import * as React from "react";
import type { AvailableTransitionDTO } from "@wb/types";
import type { WaitingTask } from "./waiting";

/**
 * The rows waiting on the signed-in user (ops: from the my-tasks data it already loads), offered to the grid's Action column so a
 * waiting row shows its main action by name. Absent (the builder, a report, a "view as" preview): no Action column, and a Status cell keeps its chevron.
 */
export interface WaitingActions {
  /** The task of this row on this status column, if the user has one. */
  find(rowId: string, statusColumnId: string): WaitingTask | undefined;
  /** The tasks have been read (or the read failed): before that a running row may have a task the grid has not seen, so it offers no Start. */
  tasksLoaded: boolean;
  /** The "Waiting on me" filter is on: the Action column is then pinned at the right edge; without it, it is the last column and scrolls. */
  filterOn: boolean;
  /** Opens the take-action dialog for the task's transition. */
  take(task: WaitingTask, transition: AvailableTransitionDTO): void;
}

const Ctx = React.createContext<WaitingActions | null>(null);
export const WaitingProvider = Ctx.Provider;
export const useWaiting = (): WaitingActions | null => React.useContext(Ctx);
