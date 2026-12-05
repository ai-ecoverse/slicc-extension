export const seven = `  async checkContent(tabId, method, params = {}) {
    if (method === 'IO.read' && this.state.streams.get(textOf(params.handle))?.page === false)
      return;
    const reads = errorPageRead(method);
    if (!reads && typeof params.frameId !== 'string') return;
    const tree = await bounded(
      this.send(tabId, 'Page.getFrameTree', {}),
      2000,
      'content frame'
    ).catch(() => refusal());
    const root = frameIn(tree?.frameTree);
    if (
      !root ||
      typeof root.id !== 'string' ||
      !root.id ||
      typeof root.url !== 'string' ||
      !root.url ||
      typeof root.securityOrigin !== 'string'
    )
      refusal();
    if (typeof params.frameId === 'string' && !frameIn(tree?.frameTree, params.frameId)) refusal();
    if (!reads) return;
    if (
      anyProtected(root.url) ||
      anyProtected(root.securityOrigin) ||
      treeNamesProtected(tree?.frameTree, true)
    )
      refusal();
    if (method.startsWith('Runtime.')) return;
    const frames = await bounded(
      Promise.resolve().then(() => this.api.webNavigation?.getAllFrames?.({ tabId })),
      2000,
      'content frames'
    ).catch(() => refusal());
    if (!Array.isArray(frames) || frames.length === 0) refusal();
    if (frames.some((frame) => frame.errorOccurred === true && anyProtected(frame.url))) refusal();
  }`;
