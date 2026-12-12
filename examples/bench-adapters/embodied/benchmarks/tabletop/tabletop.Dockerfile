ARG SIMULATOR_BASE=orbit/simpler-native:reference
FROM ${SIMULATOR_BASE} AS base
RUN --mount=type=cache,target=/root/.cache/pip pip install websockets==13.1

FROM python:3.11-slim-bookworm@sha256:a83ba18aef0f865b1a4a611c2cf460fe446f2795673bbb9fe43be570439e3b39 AS metaworld
RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources && \
    apt-get update && apt-get install -y --no-install-recommends \
    libegl1 libgl1 libosmesa6 libglib2.0-0 libgomp1 && rm -rf /var/lib/apt/lists/*
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install metaworld==3.1.2 gymnasium==1.2.1 mujoco==3.3.0 numpy==1.26.4 packaging==25.0 \
    imageio==2.37.0 imageio-ffmpeg==0.6.0 msgpack==1.1.0 msgpack-numpy==0.4.8 websockets==13.1
# Build all 2,500 goals once with the native generator. Only the image supplies serialized tasks.
RUN MUJOCO_GL=osmesa PYOPENGL_PLATFORM=osmesa python - <<'PY'
import json
from metaworld import MT50
from metaworld.wrappers import _serialize_task
with open("/opt/mt50-seed0.json", "w") as output:
    json.dump([_serialize_task(t) for t in MT50(seed=0).train_tasks], output)
PY
COPY examples/bench-adapters/embodied/runtime/nvidia_egl.json /usr/share/glvnd/egl_vendor.d/10_nvidia.json
ENV NVIDIA_DRIVER_CAPABILITIES=graphics,compute,utility PYTHONUNBUFFERED=1
ENTRYPOINT ["python"]

FROM base AS maniskill
ARG MANISKILL_VERSION=3.0.1
RUN --mount=type=bind,from=torch_wheels,target=/wheels \
    pip install --no-index --find-links=/wheels 'torch==2.4.1+cu124'
RUN --mount=type=cache,target=/root/.cache/pip pip install "mani_skill==${MANISKILL_VERSION}" 'sapien==3.0.3' 'gymnasium==0.29.1'
RUN --mount=type=bind,from=physx,source=linux-so.zip,target=/tmp/linux-so.zip \
    echo '167a01aad7381afef963b89169968c289e7b653880a7a823c116d87ee5c00fc6  /tmp/linux-so.zip' | sha256sum -c - && \
    python -m zipfile -e /tmp/linux-so.zip /root/.sapien/physx/105.1-physx-5.3.1.patch0
COPY --from=rlinf /rlinf/envs/sim/maniskill/tasks/put_on_in_scene_multi.py /opt/orbit/rlinf/orbit_maniskill_task.py
ENV PYTHONPATH=/opt/orbit/rlinf MS_ASSET_DIR=/maniskill-data MANISKILL_ASSET_DIR=/maniskill-data/rlinf
