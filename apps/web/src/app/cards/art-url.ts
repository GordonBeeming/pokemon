export function artImageSrc(url: string | null): string | null {
  // Older views have the card ID but no artwork revision. Move their custom
  // images off the original, long-lived cached URL.
  return url && /^\/api\/art\/custom_[^/?#]+\/(?:high|low)$/u.test(url) ? `${url}?v=current` : url;
}
