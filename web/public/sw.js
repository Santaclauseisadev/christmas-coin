/* Christmas Coin drops: shows the "your prize has landed" ping sent by the payout worker. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {body: event.data ? event.data.text() : ""};
  }
  const title = data.title || "Christmas Coin";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || "Your drop prize has landed.",
      tag: data.tag || data.claimId || "xmas-drop",
      icon: "/icon.svg",
      badge: "/icon.svg",
      data: {url: data.url || "/drops", claimId: data.claimId || null, signature: data.signature || null},
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || "/drops", self.location.origin).toString();
  event.waitUntil(
    self.clients.matchAll({type: "window", includeUncontrolled: true}).then((list) => {
      for (const c of list) {
        if (c.url === url && "focus" in c) return c.focus();
      }
      return self.clients.openWindow(url);
    }),
  );
});
