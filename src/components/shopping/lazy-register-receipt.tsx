"use client";

import { useState, type ComponentProps } from "react";
import { Camera } from "lucide-react";
import { Button } from "@/components/ui/button";
import { LazyDialog, preloadOnIntent } from "@/components/ui/lazy-dialog";
import { loadRegisterReceiptDialog } from "@/components/shopping/lazy-dialogs";
import type { RegisterReceiptDialog } from "@/components/shopping/register-receipt-dialog";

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
 */
export function LazyRegisterReceipt(props: ComponentProps<typeof RegisterReceiptDialog>) {
  const [requested, setRequested] = useState(false);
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
      {(RegisterReceipt) => <RegisterReceipt {...props} defaultMenuOpen />}
    </LazyDialog>
  );
}
