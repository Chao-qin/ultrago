// The session outlives the window. Never dereference native objects in late requests.
export function installWorkbenchAuth(contents, coordinator) {
  const { id, session } = contents;
  const { webRequest } = session;
  let active = true;
  function dispose() {
    if (!active) return;
    active = false;
    webRequest.onBeforeSendHeaders(null);
  }
  webRequest.onBeforeSendHeaders((details, callback) => {
    const { requestHeaders } = details;
    if (active && details.webContentsId === id && URL.canParse(details.url)
      && new URL(details.url).origin === coordinator.ingress?.origin) {
      requestHeaders.Authorization = `Bearer ${coordinator.token}`;
    }
    callback({ requestHeaders });
  });
  contents.once('destroyed', dispose);
  return dispose;
}
