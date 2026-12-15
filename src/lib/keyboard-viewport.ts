export type KeyboardViewportInput = {
  focused: boolean;
  baselineHeight: number;
  viewportHeight: number;
  offsetTop: number;
  scale: number;
  workspaceTop: number;
};

export function keyboardWorkspaceHeight({ focused, baselineHeight, viewportHeight, offsetTop, scale, workspaceTop }: KeyboardViewportInput) {
  const normalScale = Math.abs(scale - 1) < 0.05;
  const visibleBottom = offsetTop + viewportHeight;
  if (!focused || !normalScale || baselineHeight - visibleBottom <= 140) return null;
  return Math.max(0, visibleBottom - workspaceTop);
}
