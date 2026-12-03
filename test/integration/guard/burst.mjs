const witnesses = new Set([
  'Network.requestWillBeSent',
  'Page.frameNavigated',
  'Runtime.executionContextCreated',
  'DOM.documentUpdated',
  'CSS.styleSheetAdded',
  'Log.entryAdded',
  'Audits.issueAdded',
]);

export function traceBurst(client, variant) {
  const send = client.send.bind(client);
  let stop;
  client.send = (method, params, session) => {
    if (method === 'Page.navigate' && session && typeof params?.url === 'string' && !stop) {
      const tag = URL.parse(params.url)?.searchParams.get('burst');
      if (tag) {
        const seen = new Set();
        const off = client.on((event) => {
          if (event.sessionId !== session || !witnesses.has(event.method)) return;
          if (
            event.method === 'Log.entryAdded' &&
            !event.params.entry?.text?.includes('recover-' + tag)
          )
            return;
          if (
            event.method === 'Audits.issueAdded' &&
            !(
              event.params.issue?.code === 'ContentSecurityPolicyIssue' &&
              JSON.stringify(event.params.issue.details).includes('recover-' + tag)
            )
          )
            return;
          seen.add(event.method);
        });
        stop = () => {
          off();
          console.log(
            'burst-recovery',
            JSON.stringify({
              transport: client.transport,
              variant,
              missing: [...witnesses].filter((name) => !seen.has(name)),
            })
          );
        };
      }
    }
    return send(method, params, session);
  };
  return () => stop?.();
}
