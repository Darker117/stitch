# Key layouts in /product, /system_ext, /vendor or /odm win over /system's: a copy of ours goes over any that exists.
for part in product system_ext vendor odm; do
  if [ -f "/$part/usr/keylayout/mtk-kpd.kl" ]; then
    mkdir -p "$MODPATH/system/$part/usr/keylayout"
    cp "$MODPATH/system/usr/keylayout/mtk-kpd.kl" "$MODPATH/system/$part/usr/keylayout/"
    ui_print "- also replacing /$part/usr/keylayout/mtk-kpd.kl"
  fi
done
