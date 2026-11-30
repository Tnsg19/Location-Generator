// export.js — read/write the map-making.app / GeoGuessr "customCoordinates" JSON format.

import { isOfficialPano } from './streetview.js';

const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;

/** One pin → one entry, exactly in the shape of the sample file. */
export function pinToCoord(p, { pinPanoId = false } = {}) {
  if (p.raw) return p.raw; // imported pins are re-exported untouched
  const extra = {};
  if (p.panoId) extra.panoId = p.panoId;
  if (p.panoDate) extra.panoDate = p.panoDate;
  return {
    lat: p.lat,
    lng: p.lng,
    heading: round(p.heading ?? 0, 6),
    pitch: 0,
    zoom: 0,
    // Older imagery must be pinned, otherwise GeoGuessr would load the current panorama.
    panoId: (pinPanoId || p.locked) && p.panoId ? p.panoId : null,
    countryCode: null,
    stateCode: null,
    extra,
  };
}

/** Same layout as the sample: one coordinate per line. */
export function toMapJSON(name, pins, opts) {
  const lines = pins.map((p) => JSON.stringify(pinToCoord(p, opts)));
  return `{"name":${JSON.stringify(name)},"customCoordinates":[\n${lines.join(',\n')}\n]}`;
}

export function parseMapJSON(text) {
  const d = JSON.parse(text);
  const list = Array.isArray(d) ? d : d.customCoordinates;
  if (!Array.isArray(list)) throw new Error('No "customCoordinates" array in this file.');
  const pins = list
    .filter((c) => Number.isFinite(c?.lat) && Number.isFinite(c?.lng))
    .map((c) => {
      const panoId = c.panoId || c.extra?.panoId || null;
      return {
        lat: c.lat,
        lng: c.lng,
        heading: c.heading ?? 0,
        panoId,
        panoDate: c.extra?.panoDate ?? null,
        official: panoId ? isOfficialPano(panoId) : true,
        locked: Boolean(c.panoId),
        raw: c,
      };
    });
  return { name: typeof d.name === 'string' ? d.name : '', pins };
}

export function downloadText(filename, text) {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
