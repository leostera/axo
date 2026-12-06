import Foundation

/// The only values the native app sends into an opaque widget frame.
public struct WidgetEnvironment: Equatable, Sendable {
  public let dark: Bool
  public let reducedMotion: Bool

  public init(dark: Bool, reducedMotion: Bool) {
    self.dark = dark
    self.reducedMotion = reducedMotion
  }

  private var literal: String {
    "{version:1,colorScheme:'\(dark ? "dark" : "light")',reducedMotion:\(reducedMotion)}"
  }

  public var updateScript: String {
    "document.querySelector('iframe')?.contentWindow.postMessage({axo:'theme',environment:\(literal)}, '*')"
  }

  /// A trusted, empty viewport around an opaque iframe. The caller never loads agent HTML as the main document.
  public func document(html: String) -> String {
    let widget = #"""
    <!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'unsafe-inline' https://cdn.jsdelivr.net; img-src data: blob: https://cdn.jsdelivr.net; font-src data: https://cdn.jsdelivr.net; media-src data: blob:; connect-src https://cdn.jsdelivr.net; worker-src blob:; form-action 'none'; base-uri 'none'">
    <style>
    :root{--bg:transparent;--font:system-ui;--mono:ui-monospace,monospace;--radius:12px;--fg:#000;--muted:#595962;--accent:#005abb;--border:#ccc}
    :root[data-appearance=dark]{--fg:#fff;--muted:#b0b0ba;--accent:#77b9ff;--border:#555}
    html,body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.45 var(--font)}a{color:var(--accent)}img,svg,canvas{max-width:100%}
    </style><script>(()=>{
      const root=document.documentElement, widget=window.axoWidget={};
      function apply(next){
        const previous=widget.environment;
        if(previous?.colorScheme===next.colorScheme && previous.reducedMotion===next.reducedMotion)return;
        root.style.colorScheme=root.dataset.appearance=next.colorScheme;
        widget.environment=Object.freeze(next);
        dispatchEvent(new CustomEvent('axo:environment',{detail:next}));
      }
      apply(\#(literal));
      addEventListener('message',event=>{if(event.source===parent && event.data?.axo==='theme')apply(event.data.environment)});
      new ResizeObserver(()=>parent.postMessage({axo:'size',height:Math.ceil(root.getBoundingClientRect().height)},'*')).observe(root);
      document.addEventListener('click',event=>{
        const link=event.target.closest?.('a');if(!link)return;
        event.preventDefault();if(link.protocol==='https:')parent.postMessage({axo:'open',url:link.href},'*');
      },true);
    })();</script>
    """# + html
    let attribute = widget.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "\"", with: "&quot;")
    return """
    <!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
    <style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block}</style>
    <iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="\(attribute)"></iframe>
    """
  }
}
