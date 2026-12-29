// Tells React that act() is in use here. Without it React says, at every update
// inside act(), "not configured to support act" (7,151 lines in one run of the
// suite), and says nothing of the update that a test really forgot to wrap.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export {};
