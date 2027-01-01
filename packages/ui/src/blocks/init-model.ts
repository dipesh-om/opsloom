import { PALETTE_INIT_SCRIPT } from "./palette-model.ts";
import { THEME_INIT_SCRIPT } from "./theme-model.ts";

/**
 * Everything that must be on `<html>` before first paint, as ONE script: the light/dark class, then the Violet palette. Two separate scripts let
 * the parser paint between them (dark with the wrong palette for a frame); one script is a single parser-blocking step. Each part has its own
 * try/catch, so blocked storage in one cannot skip the other.
 */
export const INIT_SCRIPT = `${THEME_INIT_SCRIPT};${PALETTE_INIT_SCRIPT}`;
