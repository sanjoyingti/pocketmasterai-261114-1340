/* YouTube links: find which song a link is (title + channel, from YouTube's public oEmbed endpoint),
 * so the Tone AI can search the tone for it. The video itself is not downloaded. */
(function (g) {
  'use strict';
  var RE = /(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube\.com\/(?:watch\?[^\s]*?v=|shorts\/|live\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})[^\s]*/i;

  /** -> {id, url, match} for the first YouTube link in a text, or null */
  function find(text) {
    var m = RE.exec(String(text || ''));
    return m ? { id: m[1], url: 'https://www.youtube.com/watch?v=' + m[1], match: m[0] } : null;
  }
  /** "Guns N' Roses - November Rain (Official Music Video) [HD]" -> "Guns N' Roses - November Rain" */
  function cleanTitle(t) {
    return String(t || '')
      .replace(/[\(\[][^\)\]]*(official|video|audio|lyric|lyrics|hd|hq|4k|remaster(ed)?|visuali[sz]er|music video|full album|live at[^\)\]]*)[^\)\]]*[\)\]]/gi, ' ')
      .replace(/\b(official (music )?video|official audio|lyric video|with lyrics)\b/gi, ' ')
      .replace(/\s*[|•]\s*.*$/, '')
      .replace(/\s{2,}/g, ' ').replace(/[\s\-–:]+$/, '').trim();
  }
  /** -> {title, rawTitle, channel} */
  async function lookup(http, link) {
    var r = await http({ url: 'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(link.url), timeout: 15000 });
    if (r.status === 401 || r.status === 403) throw new Error('That YouTube video is private or cannot be looked up.');
    if (r.status === 404 || r.status === 400) throw new Error('YouTube does not know that link. Check it and try again.');
    if (r.status !== 200) throw new Error('Could not reach YouTube (' + r.status + ').');
    var o = JSON.parse(r.text);
    var channel = String(o.author_name || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim();
    var title = cleanTitle(o.title);
    // auto-generated "Topic" channels and VEVO put only the song name in the title: add the artist
    if (channel && title.toLowerCase().indexOf(channel.toLowerCase()) < 0 && !/ - /.test(title)) title = channel + ' - ' + title;
    return { title: title, rawTitle: String(o.title || ''), channel: channel };
  }
  /** Replace the link in a chat message with what it is. -> {text, info} */
  async function rewrite(http, text) {
    var link = find(text);
    if (!link) return null;
    var info = await lookup(http, link);
    var rest = String(text).replace(link.match, ' ').replace(/\s{2,}/g, ' ').trim();
    var ask = rest ? rest + ' - song: "' + info.title + '"' : 'Find the guitar tone of "' + info.title + '"';
    return { text: ask + ' (from the YouTube video "' + info.rawTitle + '" by ' + (info.channel || 'unknown channel') + ')', info: info, link: link };
  }

  var api = { find: find, cleanTitle: cleanTitle, lookup: lookup, rewrite: rewrite };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else g.PMYouTube = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
