import { frameContentProtected, guard, heldFailure } from './guard.js';

const refuse = () => {
  throw new Error(guard.refusal('reply.unprojectable'));
};

export function sealedTreePage(tree, tab) {
  const frames = [];
  const visit = (node, parentId) => {
    const f = node?.frame;
    if (!f?.id || !f.loaderId || typeof f.url !== 'string' || f.parentId !== parentId) refuse();
    const fact = {
      id: f.id,
      parentId,
      loaderId: f.loaderId,
      url: f.url,
      securityOrigin: f.securityOrigin,
      unreachableUrl: f.unreachableUrl,
      ...(parentId ? { type: 'iframe' } : {}),
      ...(tab.residual.get(f.id) === f.loaderId ? { originRead: 'failed' } : {}),
    };
    if (
      (parentId && heldFailure(f)) ||
      (tab.frames.get(f.id) === true && !frameContentProtected(fact))
    )
      refuse();
    frames.push(fact);
    for (const child of node.childFrames ?? []) visit(child, f.id);
  };
  visit(tree, undefined);
  const page = { frames, revision: JSON.stringify([tab.originRevision, frames]) };
  if (!guard.sealed(frames[0]) || guard.frameClass(frames[0]).protected) refuse();
  return page;
}

export function projectSealedTree(method, params, page, result, observed) {
  const decision = guard.reply({ method, params, page, result, observed });
  if (decision.action === 'refuse' || !decision.result?.frameTree) refuse();
  return decision.result;
}
