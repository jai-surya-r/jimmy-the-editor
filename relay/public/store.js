// A tiny key-value store in IndexedDB, shared by the page and the service worker (which can't read localStorage).
//   pairings: [{ mailbox, label, phoneId, key }]   one per Jimmy account this phone is paired with
//   notified: { [mailbox]: last message id shown as a notification }
//   seen:     { [mailbox]: last message id seen in the app }
self.jimmyStore = (function () {
  var opening = null;
  function db() {
    return opening || (opening = new Promise(function (resolve, reject) {
      var r = indexedDB.open('jimmy', 1);
      r.onupgradeneeded = function () { r.result.createObjectStore('kv'); };
      r.onsuccess = function () { resolve(r.result); };
      r.onerror = function () { opening = null; reject(r.error); };
    }));
  }
  function run(mode, fn) {
    return db().then(function (d) {
      return new Promise(function (resolve, reject) {
        var t = d.transaction('kv', mode);
        var req = fn(t.objectStore('kv'));
        t.oncomplete = function () { resolve(req ? req.result : undefined); };
        t.onerror = function () { reject(t.error); };
      });
    });
  }
  return {
    get: function (k) { return run('readonly', function (s) { return s.get(k); }); },
    set: function (k, v) { return run('readwrite', function (s) { return s.put(v, k); }); },
  };
})();
