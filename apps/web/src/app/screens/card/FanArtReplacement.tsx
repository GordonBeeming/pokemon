import { useMutation, useQueryClient } from '@tanstack/react-query';
import { FAN_ART_IMAGE_MAX_BYTES } from '@pokedex/shared';
import { useRef, useState, type FormEvent, type ReactElement } from 'react';
import { z } from 'zod';
import { ApiError, apiFetch } from '../../api/client';
import { useToast } from '../../ui/Toast';

const MAX_PHOTO_BYTES = 15 * 1024 * 1024;
const JPEG_PREFIX = 'data:image/jpeg;base64,';
const MAX_ENCODED_IMAGE = Math.floor(FAN_ART_IMAGE_MAX_BYTES / 3) * 4;
const replaced = z.object({ ok: z.literal(true), changed: z.boolean() });

function encodeArtwork(image: ImageBitmap, maxSide: number): string {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('This browser could not prepare the image.');
  for (const size of [maxSide, maxSide * 0.7]) {
    const scale = Math.min(1, size / Math.max(image.width, image.height));
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.92, 0.75]) {
      const encoded = canvas.toDataURL('image/jpeg', quality);
      if (!encoded.startsWith(JPEG_PREFIX))
        throw new Error('This browser could not save a JPG image.');
      if (encoded.length - JPEG_PREFIX.length <= MAX_ENCODED_IMAGE)
        return encoded.slice(JPEG_PREFIX.length);
    }
  }
  throw new Error('Choose a smaller artwork image.');
}

export function FanArtReplacement({ cardId }: { cardId: string }): ReactElement {
  const fileInput = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();
  const toast = useToast();
  const [file, setFile] = useState<File>();
  const [error, setError] = useState<string>();
  const replacement = useMutation({
    mutationFn: async (file: File) => {
      if (file.size > MAX_PHOTO_BYTES) throw new Error('Choose an image smaller than 15 MB.');
      const image = await createImageBitmap(file).catch(() => {
        throw new Error('Choose a JPG, PNG or WebP image that opens in your browser.');
      });
      try {
        return await apiFetch(`/api/catalogue/${encodeURIComponent(cardId)}/fan-art`, replaced, {
          method: 'PUT',
          body: { high: encodeArtwork(image, 1200), low: encodeArtwork(image, 420) },
        });
      } finally {
        image.close();
      }
    },
    onSuccess: async ({ changed }) => {
      if (!changed) return;
      await Promise.all(
        ['catalogue', 'binders', 'dashboard', 'wanted', 'pokedex'].map((scope) =>
          queryClient.invalidateQueries({ queryKey: [scope] }),
        ),
      );
    },
  });

  async function replace(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!file || replacement.isPending) return;
    setError(undefined);
    try {
      const result = await replacement.mutateAsync(file);
      if (fileInput.current) fileInput.current.value = '';
      setFile(undefined);
      toast('success', result.changed ? 'Artwork replaced.' : 'This artwork is already in use.');
    } catch (failure) {
      setError(
        failure instanceof ApiError
          ? failure.status === 409
            ? 'The artwork changed while you were uploading it. Check the latest artwork and try again.'
            : 'The artwork could not be replaced. Try another image or try again.'
          : failure instanceof Error
            ? failure.message
            : 'The artwork could not be prepared.',
      );
    }
  }

  return (
    <details className="fan-art-replacement">
      <summary>Replace artwork</summary>
      <form onSubmit={(event) => void replace(event)}>
        <label>
          <span>New artwork</span>
          <input
            type="file"
            ref={fileInput}
            accept="image/jpeg,image/png,image/webp"
            disabled={replacement.isPending}
            onChange={(event) => {
              setFile(event.currentTarget.files?.[0]);
              setError(undefined);
            }}
          />
        </label>
        <button className="button-primary" type="submit" disabled={!file || replacement.isPending}>
          {replacement.isPending ? 'Replacing…' : 'Save artwork'}
        </button>
        {error ? <p role="alert">{error}</p> : null}
      </form>
    </details>
  );
}
