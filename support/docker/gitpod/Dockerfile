FROM gitpod/workspace-postgres

# Gitpod will not rebuild PROFESSIONAL PHOTOGRAPHERS's dev image unless *some* change is made to this Dockerfile.
# To trigger a rebuild, simply increase this counter:
ENV TRIGGER_REBUILD 3

# Install PROFESSIONAL PHOTOGRAPHERS's dependencies.
RUN sudo apt-get update -q && sudo apt-get install -qy \
 ffmpeg \
 openssl \
 redis-server
