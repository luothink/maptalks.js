import * as maptalks from 'maptalks';
import * as reshader from '../reshader';

const TexturePoolable = function <T extends maptalks.MixinConstructor>(Base: T) {
    const poolable = class extends Base {
        _textures: reshader.Texture2D[] = [];

        /**
         * Get a texture from cache or create one if cache is empty
         */
        getTexture(): maptalks.WithNull<reshader.Texture2D> {
            if (!this._textures) {
                this._textures = [];
            }
            const textures = this._textures;
            return textures && textures.length > 0 ? textures.pop() : null;
        }

        /**
         * Save a texture to the cache. Pool is capped to prevent unbounded VRAM growth
         * and accumulation of Texture2D wrapper objects on the JS heap.
         * 将纹理保存到缓存。纹理池设有上限，防止显存无限增长
         * 以及 JS 堆上 Texture2D 包装对象的持续累积。
         */
        saveTexture(texture: reshader.Texture2D) {
            // cap texture pool to control GPU memory.
            // Each RGBA 256x256 texture ≈ 256KB VRAM.
            // 256 textures ≈ 64MB VRAM → 128 textures ≈ 32MB (32MB savings).
            // Texture recycle frequency is high during pan/zoom; 128 still provides ample reuse
            // while significantly reducing GPU memory pressure under concurrent layers.
            // Configurable via GlobalConfig.texturePoolSize.
            // 为纹理池设置上限以控制 GPU 显存。
            // 每张 RGBA 256x256 纹理约占 256KB 显存。
            // 256 张 ≈ 64MB 显存 → 128 张 ≈ 32MB（节省 32MB）。
            // 平移/缩放期间纹理回收频率很高，128 张仍能提供充足的复用，
            // 同时在多图层并发场景下显著降低 GPU 显存压力。
            // 可通过 GlobalConfig.texturePoolSize 配置。
            const MAX_POOL = (maptalks as any).GlobalConfig?.texturePoolSize ?? 128;
            if (this._textures.length >= MAX_POOL) {
                // 【§22 crossfade 纹理守护】溢出淘汰时跳过仍被子级 mesh crossfade
                // 引用（_fadeRefCount > 0）的纹理：父级瓦片在淡入中途被淘汰后其
                // 纹理回池，若此时被销毁，子级 mesh 会带着已销毁纹理继续渲染
                // （"reading 'data'" / "setting 'min'" 连锁崩溃）。按插入序找到
                // 最旧的无引用纹理淘汰；全部被引用则暂时超限不销毁（引用随淡入
                // 结束很快释放，下次 saveTexture 再回收，池上限退化为软上限）。
                // crossFadeTextureGuard = false 回退 FIFO 无守护行为（A/B 用）。
                const guard = (maptalks as any).GlobalConfig?.crossFadeTextureGuard !== false;
                let staleIndex = -1;
                for (let i = 0; i < this._textures.length; i++) {
                    const t = this._textures[i];
                    if (!guard || !(t as any)._fadeRefCount) {
                        staleIndex = i;
                        break;
                    }
                }
                if (staleIndex >= 0) {
                    const stale = this._textures.splice(staleIndex, 1)[0];
                    if (stale && stale.dispose) {
                        stale.dispose();
                    }
                }
            }
            this._textures.push(texture);
        }

        disposeTexturePool() {
            const textures = this._textures;
            for (let i = 0; i < textures.length; i++) {
                textures[i].dispose();
            }
            this._textures = [];
        }
    };
    return poolable;
}

export default TexturePoolable;
