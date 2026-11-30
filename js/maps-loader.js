// maps-loader.js — loads the Google Maps JavaScript API with a user-supplied key.

let pending = null;

export function loadGoogleMaps(key) {
  if (window.google?.maps?.importLibrary) return Promise.resolve(window.google);
  if (pending) return pending;
  pending = new Promise((resolve, reject) => {
    const cb = '__locationGeneratorMapsReady';
    window[cb] = () => resolve(window.google);
    const params = new URLSearchParams({ key, v: 'weekly', loading: 'async', callback: cb });
    const s = document.createElement('script');
    s.src = `https://maps.googleapis.com/maps/api/js?${params}`;
    s.async = true;
    s.onerror = () => {
      pending = null;
      reject(new Error('Could not load the Google Maps JavaScript API.'));
    };
    document.head.append(s);
  });
  return pending;
}
