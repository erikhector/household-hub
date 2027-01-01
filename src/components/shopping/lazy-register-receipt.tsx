"use client";

import { useEffect, useState, type ComponentProps } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { Camera } from "lucide-react";
import { Button } from "@/components/ui/button";
import { LazyDialog, preloadOnIntent } from "@/components/ui/lazy-dialog";
import { loadRegisterReceiptDialog } from "@/components/shopping/lazy-dialogs";
import type { RegisterReceiptDialog } from "@/components/shopping/register-receipt-dialog";
import { SHARE_PHOTO_LOST, SHARE_PHOTO_PARAM } from "@/lib/share-target";
import { readSharedReceipt } from "@/lib/shopping/shared-receipt";

/**
 * PERF-40: the "Register receipt" button on the shopping lists overview, with
 * the register flow (matcher, item combobox, review rows) loaded on demand.
 * Most visits to the overview only open a list, so that code shouldn't be in
 * its first-load JavaScript.
 *
 * Same shape as LazyReceiptScan: RegisterReceiptDialog owns its opener (a
 * menu button), so until its chunk is mounted this renders a stand-in that
 * looks the same. A tap asks for the real one, which mounts with its menu
 * already open, so the first tap still lands on "Take photo / Choose photo".
 * The chunk is normally fetched in idle time, or on pointer-enter / focus /
 * touch-start of the stand-in, long before that.
 *
 * GAP-117: a receipt photo shared from another app waits on the device for
 * this page, which opens the dialog on it. Looked for on every visit rather
 * than on a URL flag, so a share interrupted by a login, a reload or no
 * signal still turns up here instead of sitting unseen on the device.
 */
export function LazyRegisterReceipt(props: ComponentProps<typeof RegisterReceiptDialog>) {
  const [requested, setRequested] = useState(false);
  const [sharedPhoto, setSharedPhoto] = useState<File | null>(null);
  useEffect(() => {
    let left = false;
    void readSharedReceipt().then((photo) => {
      if (!photo || left) return;
      setSharedPhoto(photo);
      setRequested(true);
    });
    return () => {
      left = true;
    };
  }, []);

  // A shared photo nothing could keep (src/app/api/share-target/route.ts):
  // say so once, then strip the param so a reload doesn't repeat it.
  const router = useRouter();
  const pathname = usePathname();
  const photoLost = useSearchParams().get(SHARE_PHOTO_PARAM) === SHARE_PHOTO_LOST;
  const lostMessage = props.dict.sharedPhotoLost;
  useEffect(() => {
    if (!photoLost) return;
    toast.info(lostMessage, { id: "shared-photo-lost", duration: 8000 });
    router.replace(pathname, { scroll: false });
  }, [photoLost, lostMessage, pathname, router]);

  return (
    <LazyDialog
      loader={loadRegisterReceiptDialog}
      open={requested}
      onLoadError={() => setRequested(false)}
      fallback={
        <Button
          type="button"
          variant="outline"
          aria-haspopup="menu"
          onClick={() => setRequested(true)}
          {...preloadOnIntent(loadRegisterReceiptDialog)}
        >
          <Camera className="size-4" />
          {props.dict.button}
        </Button>
      }
    >
      {(RegisterReceipt) => (
        // Keyed, since the dialog takes the photo at mount and a tap on the
        // button can have mounted it just before the photo was found.
        <RegisterReceipt
          key={sharedPhoto ? "shared" : "own"}
          {...props}
          defaultMenuOpen={!sharedPhoto}
          sharedPhoto={sharedPhoto}
        />
      )}
    </LazyDialog>
  );
}
