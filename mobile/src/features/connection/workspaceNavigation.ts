export type NavigationStateNode = {
  key?: string;
  index?: number;
  routeNames?: string[];
  routes?: {
    name?: string;
    state?: NavigationStateNode;
  }[];
};

export type WorkspaceResetAction = Readonly<{
  type: "RESET";
  target: string;
  payload: {
    index: number;
    routes: { name: string }[];
  };
}>;

export type NavigationContainerLike = {
  isReady?: () => boolean;
  getRootState?: () => NavigationStateNode | undefined;
  dispatch?: (action: WorkspaceResetAction) => void;
};

/**
 * Resets the mounted LinkedWorkspace `<Stack>` navigator back to a single
 * `"index"` route without touching ExpoRoot's outer `"__root"` navigator.
 *
 * Targeting the inner stack by key:
 * - Clears multi-screen stacks (pushed sessions or nested modal stacks like
 *   `/settings`) completely so no routes from the previous host remain on the
 *   back stack.
 * - Is a safe no-op when LinkedWorkspace is unmounted (for example when
 *   WorkspacePicker or ConnectScreen is shown), preventing `REPLACE __root`
 *   remounts of RootLayout and ConnectionProvider.
 */
export function resetWorkspaceStack(
  navigation: NavigationContainerLike | null | undefined,
): boolean {
  if (!navigation?.getRootState || !navigation.dispatch) return false;
  if (navigation.isReady && !navigation.isReady()) return false;
  const root = navigation.getRootState();
  const rootRoute = root?.routes?.[root.index ?? 0];
  const stack = rootRoute?.state;
  if (
    !stack?.key ||
    stack.key === root?.key ||
    !stack.routeNames?.includes("index")
  ) {
    return false;
  }
  navigation.dispatch({
    type: "RESET",
    target: stack.key,
    payload: {
      index: 0,
      routes: [{ name: "index" }],
    },
  });
  return true;
}
