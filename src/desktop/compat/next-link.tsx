import { forwardRef, type AnchorHTMLAttributes, type MouseEvent } from "react";
import { prefetchRoute } from "../api";
import { navigate } from "../router";

type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & {
  href: string;
  replace?: boolean;
  scroll?: boolean;
  prefetch?: boolean;
};

const Link = forwardRef<HTMLAnchorElement, LinkProps>(function Link(
  { href, replace, scroll: _scroll, prefetch = true, onClick, onMouseEnter, onPointerDown, onFocus, target, rel, download, ...props },
  ref,
) {
  const internalUrl = () => {
    if ((target && target !== "_self") || download || href.startsWith("#")) return null;
    const url = new URL(href, window.location.href);
    return url.origin === window.location.origin ? url : null;
  };
  const isExternalHttp = /^https?:\/\//i.test(href) && !internalUrl();
  const warm = () => {
    if (!prefetch) return;
    const url = internalUrl();
    if (url) prefetchRoute(`${url.pathname}${url.search}${url.hash}`);
  };
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const url = internalUrl();
    if (!url) return;
    event.preventDefault();
    navigate(`${url.pathname}${url.search}${url.hash}`, { replace });
  };
  return (
    <a
      ref={ref}
      href={href}
      target={target ?? (isExternalHttp ? "_blank" : undefined)}
      rel={rel ?? (isExternalHttp ? "noopener noreferrer" : undefined)}
      download={download}
      onClick={handleClick}
      onMouseEnter={(event) => {
        warm();
        onMouseEnter?.(event);
      }}
      onPointerDown={(event) => {
        warm();
        onPointerDown?.(event);
      }}
      onFocus={(event) => {
        warm();
        onFocus?.(event);
      }}
      {...props}
    />
  );
});

export default Link;
