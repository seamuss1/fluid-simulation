# Headless Chromium on an Intel, AMD or other Mesa-supported GPU. The lab itself is not in
# the image: it is mounted read-only at /lab, so a code change needs no rebuild.
#
# Debian testing because a new GPU needs a new Mesa. Everything comes from Debian's signed
# archive. The dated tag keeps the base reproducible; the packages are whatever the archive
# held on the day of the build (`fluidctl.mjs probe` prints what you got).
FROM debian:testing-20261218-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates chromium ffmpeg fonts-dejavu-core intel-media-va-driver \
      libegl1 libgl1-mesa-dri libvulkan1 mesa-vulkan-drivers nodejs vulkan-tools \
 && rm -rf /var/lib/apt/lists/*

ENV FLUID_CONTAINER=1 HOME=/tmp
WORKDIR /lab
ENTRYPOINT ["/bin/bash", "/lab/remote/guard.sh"]
