/*
 * UX Test Lab: roda antes de qualquer script do protótipo (injetado pelo proxy).
 * O protótipo é servido pela origem do UX Test Lab. Para que cada iframe busque os
 * próprios arquivos no site certo, sem depender do cookie (que é um só para todas
 * as abas), todo caminho que começa com "/" vai para /__uxp/<origem>/<caminho>.
 * Cobre: fetch, XMLHttpRequest, elementos criados por script (script, link, img...)
 * e navegação por links e formulários (que voltam pelo runtime, com o SDK).
 */
(function () {
  try {
    var me = document.currentScript;
    var O = (me && me.getAttribute('data-origin')) || '';
    if (!/^https?:\/\//.test(O)) return;
    var P = '/__uxp/' + encodeURIComponent(O);
    var L = location.origin;
    var RESERVED = /^\/(sdk|__uxp|api\/prototype-runtime)(\/|\?|$)/;
    window.__uxlabProtoOrigin = O;
    window.__uxlabProtoPrefix = P;

    // URL absoluta do site (ou caminho da raiz na origem do UX Test Lab) -> caminho do proxy
    function rw(u) {
      try {
        var x = new URL(String(u), location.href);
        if (x.origin === L) {
          if (RESERVED.test(x.pathname)) return null;
          return P + x.pathname + x.search + x.hash;
        }
        if (x.origin === O) return P + x.pathname + x.search + x.hash;
      } catch (e) {}
      return null;
    }
    // só caminhos da raiz ("/x") e URLs do próprio site; relativos ("./x", "x") já resolvem certo
    function rwAttr(v) {
      if (typeof v !== 'string') return v;
      if (v.charAt(0) === '/' && v.charAt(1) !== '/') return RESERVED.test(v) ? v : P + v;
      if (v.indexOf(O + '/') === 0 || v === O) return P + v.slice(O.length);
      return v;
    }

    var nf = window.fetch;
    window.__uxlabNativeFetch = nf && nf.bind(window);
    if (nf) {
      window.fetch = function (i, o) {
        try {
          if (typeof i === 'string' || i instanceof URL) {
            var r = rw(i);
            if (r) return nf.call(window, r, o);
          } else if (i && i.url) {
            var r2 = rw(i.url);
            if (r2) return nf.call(window, new Request(r2, i), o);
          }
        } catch (e) {}
        return nf.call(window, i, o);
      };
    }
    var xo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (m, u) {
      var a = Array.prototype.slice.call(arguments);
      try {
        var r = rw(u);
        if (r) a[1] = r;
      } catch (e) {}
      return xo.apply(this, a);
    };

    // elementos que carregam arquivos
    [
      ['HTMLScriptElement', 'src'],
      ['HTMLLinkElement', 'href'],
      ['HTMLImageElement', 'src'],
      ['HTMLSourceElement', 'src'],
      ['HTMLMediaElement', 'src'],
      ['HTMLVideoElement', 'poster'],
      ['HTMLTrackElement', 'src'],
      ['HTMLEmbedElement', 'src']
    ].forEach(function (pair) {
      var C = window[pair[0]];
      if (!C) return;
      var d = Object.getOwnPropertyDescriptor(C.prototype, pair[1]);
      if (!d || !d.set) return;
      Object.defineProperty(C.prototype, pair[1], {
        configurable: true,
        enumerable: d.enumerable,
        get: d.get,
        set: function (v) {
          d.set.call(this, rwAttr(v));
        }
      });
    });
    var LOADERS = /^(SCRIPT|LINK|IMG|SOURCE|VIDEO|AUDIO|TRACK|EMBED)$/;
    var sa = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (n, v) {
      try {
        var name = String(n).toLowerCase();
        if ((name === 'src' || name === 'href' || name === 'poster') && LOADERS.test(this.tagName)) v = rwAttr(String(v));
      } catch (e) {}
      return sa.call(this, n, v);
    };

    // CSS criado por script (fontes e imagens com url(/...))
    function rwCss(css) {
      return typeof css !== 'string'
        ? css
        : css.replace(/url\(\s*(['"]?)(\/(?!\/)[^'")\s]*)\1\s*\)/gi, function (m, q, u) {
            return 'url(' + q + rwAttr(u) + q + ')';
          });
    }
    try {
      var tc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
      if (tc && tc.set) {
        Object.defineProperty(Node.prototype, 'textContent', {
          configurable: true,
          enumerable: tc.enumerable,
          get: tc.get,
          set: function (v) {
            tc.set.call(this, this && this.tagName === 'STYLE' ? rwCss(v) : v);
          }
        });
      }
      var SS = window.CSSStyleSheet && CSSStyleSheet.prototype;
      if (SS) {
        var ir = SS.insertRule;
        SS.insertRule = function (rule, i) {
          return ir.call(this, rwCss(rule), i);
        };
        if (SS.replaceSync) {
          var rs = SS.replaceSync;
          SS.replaceSync = function (t) {
            return rs.call(this, rwCss(t));
          };
        }
        if (SS.replace) {
          var rp = SS.replace;
          SS.replace = function (t) {
            return rp.call(this, rwCss(t));
          };
        }
      }
      if (window.FontFace) {
        var FF = window.FontFace;
        var Wrapped = function (family, source, desc) {
          return new FF(family, typeof source === 'string' ? rwCss(source) : source, desc);
        };
        Wrapped.prototype = FF.prototype;
        window.FontFace = Wrapped;
      }
    } catch (e) {}

    // navegação de página inteira (link sem roteador, formulário GET): volta pelo runtime com o SDK
    function runtimeUrl(abs) {
      return '/api/prototype-runtime?url=' + encodeURIComponent(abs) + '&nested=1';
    }
    function realTarget(href) {
      try {
        var x = new URL(href, location.href);
        if (x.origin === L) {
          if (RESERVED.test(x.pathname)) return null;
          return O + x.pathname + x.search + x.hash;
        }
        if (x.origin === O) return x.href;
      } catch (e) {}
      return null;
    }
    window.addEventListener('click', function (e) {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
      var raw = a.getAttribute('href') || '';
      if (raw.charAt(0) === '#' || /^(javascript|mailto|tel):/i.test(raw)) return;
      var t = realTarget(a.href);
      if (!t) return;
      var cur = new URL(location.href);
      var next = new URL(t);
      if (next.pathname === cur.pathname && next.search === cur.search && next.hash) return; // só âncora
      e.preventDefault();
      location.assign(runtimeUrl(t));
    });
    window.addEventListener('submit', function (e) {
      if (e.defaultPrevented) return;
      var f = e.target;
      if (!f || (f.method || 'get').toLowerCase() !== 'get') return;
      var t = realTarget(f.getAttribute('action') || location.href);
      if (!t) return;
      e.preventDefault();
      var u = new URL(t);
      new FormData(f).forEach(function (v, k) {
        if (typeof v === 'string') u.searchParams.set(k, v);
      });
      location.assign(runtimeUrl(u.href));
    });

    // Reserva: o que ainda depende do cookie (recarregar a página, navegação por script)
    // usa a origem do protótipo que a pessoa está usando agora, não a da última aba aberta.
    function claim() {
      try {
        document.cookie = 'uxlab_proto=' + encodeURIComponent(O) + '; Path=/; SameSite=Lax';
      } catch (e) {}
    }
    claim();
    window.addEventListener('beforeunload', claim);
    window.addEventListener('pointerdown', claim, true);
    window.addEventListener('keydown', claim, true);
    window.addEventListener('focus', claim);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') claim();
    });

    if (navigator.serviceWorker) {
      try {
        navigator.serviceWorker.register = function () {
          return Promise.reject(new Error('UXLab: service worker desligado no teste'));
        };
      } catch (e) {}
    }
  } catch (e) {}
})();
