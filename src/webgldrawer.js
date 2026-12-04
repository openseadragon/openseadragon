
/*
 * OpenSeadragon - WebGLDrawer
 *
 * Copyright (C) 2009 CodePlex Foundation
 * Copyright (C) 2010-2025 OpenSeadragon contributors
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are
 * met:
 *
 * - Redistributions of source code must retain the above copyright notice,
 *   this list of conditions and the following disclaimer.
 *
 * - Redistributions in binary form must reproduce the above copyright
 *   notice, this list of conditions and the following disclaimer in the
 *   documentation and/or other materials provided with the distribution.
 *
 * - Neither the name of CodePlex Foundation nor the names of its
 *   contributors may be used to endorse or promote products derived from
 *   this software without specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
 * "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
 * LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
 * A PARTICULAR PURPOSE ARE DISCLAIMED.  IN NO EVENT SHALL THE COPYRIGHT
 * OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
 * SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED
 * TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
 * PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF
 * LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
 * NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
 * SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */

(function( $ ){

    const OpenSeadragon = $; // alias for JSDoc

    // Placeholder transform for batch slots that have no drawable tile: collapses the quad to a
    // point so nothing is rasterized. Needed because the batch arrays are reused across frames and
    // would otherwise hand a stale (or undefined) matrix to the shader.
    const ZERO_MATRIX = new Float32Array(9);

    /**
     * @class WebglContextManager
     * @classdesc Handles the webgl context, isolating it from the rest of the DrawerBase API.
     * Manages WebGL context lifecycle, shaders, textures, framebuffers, and other WebGL resources.
     * @param {Object} options - Options for the context manager
     * @param {HTMLCanvasElement} options.renderingCanvas - The canvas element to use for WebGL context
     * @param {Boolean} [options.unpackWithPremultipliedAlpha=true] - Whether to premultiply alpha when uploading image and canvas tiles.
     * @param {Boolean} [options.imageSmoothingEnabled=true] - Whether image smoothing is enabled
     */
    class WebglContextManager {
        constructor(options) {
            this._renderingCanvas = options.renderingCanvas;
            this._unpackWithPremultipliedAlpha = options.unpackWithPremultipliedAlpha !== false;
            this._imageSmoothingEnabled = options.imageSmoothingEnabled !== undefined ? options.imageSmoothingEnabled : true;
            this._initShaderProgram = options.initShaderProgram;

            this._gl = null;
            this._isWebGL2 = false;
            this._extTextureFilterAnisotropic = null;
            this._maxAnisotropy = 0;

            this._firstPass = null;
            this._secondPass = null;
            this._glFrameBuffer = null;
            this._renderToTexture = null;
            this._glNumTextures = 0;
            this._unitQuad = null;

            this._destroyed = false;

            // Create WebGL context
            this._gl = this._renderingCanvas.getContext('webgl2');
            if (this._gl) {
                this._isWebGL2 = true;
                this._setupWebGLExtensions();
            } else {
                this._gl = this._renderingCanvas.getContext('webgl');
                this._isWebGL2 = false;
                if (this._gl) {
                    this._setupWebGLExtensions();
                }
            }

            if (this._gl) {
                // MAX_TEXTURE_IMAGE_UNITS cached
                this._glNumTextures = this._gl.getParameter(this._gl.MAX_TEXTURE_IMAGE_UNITS) || 0;
                this._gl.pixelStorei(this._gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, this._unpackWithPremultipliedAlpha);
            }
        }

        /**
         * Get the WebGL context
         * @returns {WebGLRenderingContext|WebGL2RenderingContext|null} The WebGL context
         */
        getContext() {
            return this._gl;
        }

        /**
         * Check if using WebGL2
         * @returns {Boolean} true if WebGL2, false if WebGL1
         */
        isWebGL2() {
            return this._isWebGL2;
        }

        /**
         * Get the maximum number of texture units
         * @returns {Number} MAX_TEXTURE_IMAGE_UNITS value, 0 once the context is lost
         */
        getMaxTextures() {
            // The cached value outlives the context: without this check a lost context keeps reporting
            // a valid count, draws silently produce nothing and recovery is never triggered.
            if (!this._gl || this._gl.isContextLost()) {
                return 0;
            }
            return this._glNumTextures;
        }

        /**
         * Get the rendering canvas element
         * @returns {HTMLCanvasElement} The canvas element
         */
        getRenderingCanvas() {
            return this._renderingCanvas;
        }

        /**
         * Get the first pass shader program and resources
         * @returns {Object|null} The first pass object with shader program, buffers, and uniforms
         */
        getFirstPass() {
            return this._firstPass;
        }

        /**
         * Get the second pass shader program and resources
         * @returns {Object|null} The second pass object with shader program, buffers, and uniforms
         */
        getSecondPass() {
            return this._secondPass;
        }

        /**
         * Get the render-to-texture framebuffer
         * @returns {WebGLFramebuffer|null} The framebuffer
         */
        getFrameBuffer() {
            return this._glFrameBuffer;
        }

        /**
         * Get the render-to-texture texture
         * @returns {WebGLTexture|null} The texture
         */
        getRenderToTexture() {
            return this._renderToTexture;
        }

        /**
         * Get the unit quad vertex buffer
         * @returns {Float32Array} The unit quad buffer
         */
        getUnitQuad() {
            return this._unitQuad;
        }

        /**
         * Set up WebGL extensions (works for both WebGL1 and WebGL2)
         * @private
         */
        _setupWebGLExtensions() {
            const gl = this._gl;

            // Anisotropic filtering extension (available in both WebGL1 and WebGL2)
            this._extTextureFilterAnisotropic =
                gl.getExtension('EXT_texture_filter_anisotropic') ||
                gl.getExtension('WEBKIT_EXT_texture_filter_anisotropic') ||
                gl.getExtension('MOZ_EXT_texture_filter_anisotropic');

            if (this._extTextureFilterAnisotropic) {
                this._maxAnisotropy = gl.getParameter(
                    this._extTextureFilterAnisotropic.MAX_TEXTURE_MAX_ANISOTROPY_EXT
                );
            }
        }

        /**
         * Get the texture filter constant (LINEAR or NEAREST)
         * @returns {Number} gl.LINEAR or gl.NEAREST
         */
        getTextureFilter() {
            const gl = this._gl;
            return this._imageSmoothingEnabled ? gl.LINEAR : gl.NEAREST;
        }

        /**
         * Apply anisotropic filtering to the currently bound texture if available. Always writes the
         * parameter, never skips: the render target is created once and updated in place, so leaving a
         * previous value behind would keep averaging samples under minification with smoothing off,
         * which is exactly what NEAREST is asked to avoid.
         * @private
         */
        _applyAnisotropy() {
            if (!this._extTextureFilterAnisotropic || !(this._maxAnisotropy > 0)) {
                return;
            }
            const gl = this._gl;
            gl.texParameterf(
                gl.TEXTURE_2D,
                this._extTextureFilterAnisotropic.TEXTURE_MAX_ANISOTROPY_EXT,
                this._imageSmoothingEnabled ? Math.min(4, this._maxAnisotropy) : 1
            );
        }

        /**
         * Apply the current filter to the texture the caller has already bound, magnification included.
         * Tile textures and the render-to-texture target must agree, since the second rendering pass
         * samples the target rather than the tiles.
         * @private
         */
        _applyTextureFilter() {
            const gl = this._gl;
            const filter = this.getTextureFilter();
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
            this._applyAnisotropy();
        }

        /**
         * Same, for the paths that do not already have the render target bound.
         * @private
         */
        _applyRenderTargetFilter() {
            const gl = this._gl;
            if (!gl || !this._renderToTexture) {
                return;
            }
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, this._renderToTexture);
            this._applyTextureFilter();
        }

        /**
         * Set up the renderer: create shaders, textures, and framebuffers
         * @param {Number} width - Canvas width
         * @param {Number} height - Canvas height
         */
        setupRenderer(width, height) {
            const gl = this._gl;
            if (!gl) {
                $.console.error('WebGL context not available for setupRenderer');
                return;
            }

            // Create unit quad once
            this._unitQuad = this.makeQuadVertexBuffer(0, 1, 0, 1);

            this._makeFirstPassShaderProgram();
            this._makeSecondPassShaderProgram();

            // set up the texture to render to in the first pass, and which will be used for rendering the second pass
            this._renderToTexture = gl.createTexture();
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, this._renderToTexture);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            this._applyTextureFilter();
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

            // set up the framebuffer for render-to-texture
            this._glFrameBuffer = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, this._glFrameBuffer);
            gl.framebufferTexture2D(
                gl.FRAMEBUFFER,
                gl.COLOR_ATTACHMENT0,
                gl.TEXTURE_2D,
                this._renderToTexture,
                0
            );

            gl.enable(gl.BLEND);
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        }

        /**
         * Resize the render-to-texture when canvas size changes
         * @param {Number} width - New canvas width
         * @param {Number} height - New canvas height
         */
        resizeRenderer(width, height) {
            const gl = this._gl;
            if (!gl) {
                return;
            }
            gl.viewport(0, 0, width, height);

            //release the old texture
            gl.deleteTexture(this._renderToTexture);
            //create a new texture and set it up
            this._renderToTexture = gl.createTexture();
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, this._renderToTexture);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            this._applyTextureFilter();
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

            //bind the frame buffer to the new texture
            gl.bindFramebuffer(gl.FRAMEBUFFER, this._glFrameBuffer);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this._renderToTexture, 0);
        }

        /**
         * Create and upload a texture for a tile
         * @param {HTMLImageElement|HTMLCanvasElement|ImageData} data - Image data to upload
         * @param {Object} options - Texture options
         * @param {Boolean} [options.unpackWithPremultipliedAlpha] - Override default unpack setting
         * @returns {WebGLTexture|null} The created texture, or null on error
         */
        createTexture(data, options = {}) {
            const gl = this._gl;
            if (!gl) {
                return null;
            }

            const texture = gl.createTexture();
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, texture);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            // The texture is bound right above, so this is the params-only variant - and it runs for
            // every tile, which is why the filter is read once rather than twice.
            this._applyTextureFilter();

            try {
                const unpackPremultipliedAlpha = options.unpackWithPremultipliedAlpha !== undefined ?
                    options.unpackWithPremultipliedAlpha :
                    this._unpackWithPremultipliedAlpha;
                gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, unpackPremultipliedAlpha);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, data);
                return texture;
            } catch (e) {
                gl.deleteTexture(texture);
                return null;
            }
        }

        /**
         * Delete a texture
         * @param {WebGLTexture} texture - The texture to delete
         */
        deleteTexture(texture) {
            if (this._gl && texture) {
                this._gl.deleteTexture(texture);
            }
        }

        /**
         * Set image smoothing enabled state
         * @param {Boolean} enabled - Whether image smoothing is enabled
         */
        setImageSmoothingEnabled(enabled) {
            enabled = !!enabled;
            if (this._imageSmoothingEnabled === enabled) {
                // Nothing to do, and the render target already carries this filter: never touch GL state
                // for a setting that did not change, however often this is called.
                return;
            }
            this._imageSmoothingEnabled = enabled;
            // Tile textures are rebuilt by the caller, but the render target is created once at setup time,
            // before the viewer gets to pass the option in, so its filter has to be updated in place.
            this._applyRenderTargetFilter();
        }

        /**
         * Set unpack with premultiplied alpha state
         * @param {Boolean} enabled - Whether to use premultiplied alpha
         */
        setUnpackWithPremultipliedAlpha(enabled) {
            this._unpackWithPremultipliedAlpha = !!enabled;
            if (this._gl) {
                this._gl.pixelStorei(this._gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, this._unpackWithPremultipliedAlpha);
            }
        }

        /**
         * Make a quad vertex buffer
         * @param {Number} left - Left coordinate
         * @param {Number} right - Right coordinate
         * @param {Number} top - Top coordinate
         * @param {Number} bottom - Bottom coordinate
         * @returns {Float32Array} Vertex buffer
         */
        makeQuadVertexBuffer(left, right, top, bottom) {
            return new Float32Array([
                left, bottom,
                right, bottom,
                left, top,
                left, top,
                right, bottom,
                right, top]);
        }

        /**
         * Create the first pass shader program
         * @private
         */
        _makeFirstPassShaderProgram() {
            const numTextures = this._glNumTextures;
            const makeMatrixUniforms = () => {
                return [...Array(numTextures).keys()].map(index => `uniform mat3 u_matrix_${index};`).join('\n');
            };
            const makeConditionals = () => {
                return [...Array(numTextures).keys()].map(index => `${index > 0 ? 'else ' : ''}if(int(a_index) == ${index}) { transform_matrix = u_matrix_${index}; }`).join('\n');
            };

            const vertexShaderProgram = `
            attribute vec2 a_output_position;
            attribute vec2 a_texture_position;
            attribute float a_index;

            ${makeMatrixUniforms()} // create a uniform mat3 for each potential tile to draw

            varying vec2 v_texture_position;
            varying float v_image_index;

            void main() {

                mat3 transform_matrix; // value will be set by the if/elses in makeConditional()

                ${makeConditionals()}

                gl_Position = vec4(transform_matrix * vec3(a_output_position, 1), 1);

                v_texture_position = a_texture_position;
                v_image_index = a_index;
            }
            `;

            const fragmentShaderProgram = `
            precision mediump float;

            // our textures
            uniform sampler2D u_images[${numTextures}];
            // our opacities
            uniform float u_opacities[${numTextures}];

            // the varyings passed in from the vertex shader.
            varying vec2 v_texture_position;
            varying float v_image_index;

            void main() {
                // can't index directly with a variable, need to use a loop iterator hack
                for(int i = 0; i < ${numTextures}; ++i){
                    if(i == int(v_image_index)){
                        gl_FragColor = texture2D(u_images[i], v_texture_position) * u_opacities[i];
                    }
                }
            }
            `;

            const gl = this._gl;

            const program = this._initShaderProgram(gl, vertexShaderProgram, fragmentShaderProgram);
            gl.useProgram(program);

            // get locations of attributes and uniforms, and create buffers for each attribute
            this._firstPass = {
                shaderProgram: program,
                aOutputPosition: gl.getAttribLocation(program, 'a_output_position'),
                aTexturePosition: gl.getAttribLocation(program, 'a_texture_position'),
                aIndex: gl.getAttribLocation(program, 'a_index'),
                uTransformMatrices: [...Array(this._glNumTextures).keys()].map(i=>gl.getUniformLocation(program, `u_matrix_${i}`)),
                uImages: gl.getUniformLocation(program, 'u_images'),
                uOpacities: gl.getUniformLocation(program, 'u_opacities'),
                bufferOutputPosition: gl.createBuffer(),
                bufferTexturePosition: gl.createBuffer(),
                bufferIndex: gl.createBuffer(),
            };

            gl.uniform1iv(this._firstPass.uImages, [...Array(numTextures).keys()]);

            // provide coordinates for the rectangle in output space, i.e. a unit quad for each one.
            const outputQuads = new Float32Array(numTextures * 12);
            for(let i = 0; i < numTextures; ++i){
                outputQuads.set(Float32Array.from(this._unitQuad), i * 12);
            }
            gl.bindBuffer(gl.ARRAY_BUFFER, this._firstPass.bufferOutputPosition);
            gl.bufferData(gl.ARRAY_BUFFER, outputQuads, gl.STATIC_DRAW); // bind data statically here, since it's unchanging
            gl.enableVertexAttribArray(this._firstPass.aOutputPosition);

            // provide texture coordinates for the rectangle in image (texture) space. Data will be set later.
            gl.bindBuffer(gl.ARRAY_BUFFER, this._firstPass.bufferTexturePosition);
            gl.enableVertexAttribArray(this._firstPass.aTexturePosition);

            // for each vertex, provide an index into the array of textures/matrices to use for the correct tile
            gl.bindBuffer(gl.ARRAY_BUFFER, this._firstPass.bufferIndex);
            const indices = [...Array(this._glNumTextures).keys()].map(i => Array(6).fill(i)).flat(); // repeat each index 6 times, for the 6 vertices per tile (2 triangles)
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(indices), gl.STATIC_DRAW); // bind data statically here, since it's unchanging
            gl.enableVertexAttribArray(this._firstPass.aIndex);
        }

        /**
         * Create the second pass shader program
         * @private
         */
        _makeSecondPassShaderProgram() {
            const vertexShaderProgram = `
            attribute vec2 a_output_position;
            attribute vec2 a_texture_position;

            varying vec2 v_texture_position;

            void main() {
                // Transform to clip space (0:1 --> -1:1)
                gl_Position = vec4(vec3(a_output_position * 2.0 - 1.0, 1), 1);

                v_texture_position = a_texture_position;
            }
            `;

            const fragmentShaderProgram = `
            precision mediump float;

            // our texture
            uniform sampler2D u_image;

            // the texCoords passed in from the vertex shader.
            varying vec2 v_texture_position;

            // the opacity multiplier for the image
            uniform float u_opacity_multiplier;

            void main() {
                gl_FragColor = texture2D(u_image, v_texture_position);
                gl_FragColor *= u_opacity_multiplier;
            }
            `;

            const gl = this._gl;

            const program = this._initShaderProgram(gl, vertexShaderProgram, fragmentShaderProgram);
            gl.useProgram(program);

            // get locations of attributes and uniforms, and create buffers for each attribute
            this._secondPass = {
                shaderProgram: program,
                aOutputPosition: gl.getAttribLocation(program, 'a_output_position'),
                aTexturePosition: gl.getAttribLocation(program, 'a_texture_position'),
                uImage: gl.getUniformLocation(program, 'u_image'),
                uOpacityMultiplier: gl.getUniformLocation(program, 'u_opacity_multiplier'),
                bufferOutputPosition: gl.createBuffer(),
                bufferTexturePosition: gl.createBuffer(),
            };

            // provide coordinates for the rectangle in output space, i.e. a unit quad for each one.
            gl.bindBuffer(gl.ARRAY_BUFFER, this._secondPass.bufferOutputPosition);
            gl.bufferData(gl.ARRAY_BUFFER, this._unitQuad, gl.STATIC_DRAW); // bind data statically here since it's unchanging
            gl.enableVertexAttribArray(this._secondPass.aOutputPosition);

            // provide texture coordinates for the rectangle in image (texture) space.
            gl.bindBuffer(gl.ARRAY_BUFFER, this._secondPass.bufferTexturePosition);
            gl.bufferData(gl.ARRAY_BUFFER, this._unitQuad, gl.DYNAMIC_DRAW); // bind data statically here since it's unchanging
            gl.enableVertexAttribArray(this._secondPass.aTexturePosition);
        }

        /**
         * Destroy the WebGL context and all resources
         */
        destroy() {
            if (this._destroyed) {
                return;
            }
            this._destroyed = true;

            const gl = this._gl;
            if (gl) {
                try {
                    // adapted from https://stackoverflow.com/a/23606581/1214731
                    const numTextureUnits = this._glNumTextures;
                    if (numTextureUnits && numTextureUnits > 0) {
                        for (let unit = 0; unit < numTextureUnits; ++unit) {
                            gl.activeTexture(gl.TEXTURE0 + unit);
                            gl.bindTexture(gl.TEXTURE_2D, null);
                            gl.bindTexture(gl.TEXTURE_CUBE_MAP, null);
                        }
                    }
                    gl.bindBuffer(gl.ARRAY_BUFFER, null);
                    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
                    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
                    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

                    // Delete all our created resources
                    if (this._secondPass && this._secondPass.bufferOutputPosition) {
                        gl.deleteBuffer(this._secondPass.bufferOutputPosition);
                    }
                    if (this._glFrameBuffer) {
                        gl.deleteFramebuffer(this._glFrameBuffer);
                    }
                } catch (e) {
                    // Context may already be lost, continue with cleanup
                    $.console.warn('Error during WebGL cleanup in WebglContextManager.destroy():', e);
                }

                const ext = gl.getExtension('WEBGL_lose_context');
                if (ext) {
                    ext.loseContext();
                }
            }

            // Clean up references
            this._gl = null;
            this._glNumTextures = 0;
            this._firstPass = null;
            this._secondPass = null;
            this._glFrameBuffer = null;
            this._renderToTexture = null;
            this._unitQuad = null;
        }

        /**
         * Check if this context manager has been destroyed
         * @returns {Boolean} true if destroyed, false otherwise
         */
        isDestroyed() {
            return this._destroyed;
        }
    }

   /**
    * @class OpenSeadragon.WebGLDrawer
    * @classdesc Default implementation of WebGLDrawer for an {@link OpenSeadragon.Viewer}. The WebGLDrawer
    * defines its own data type that ensures textures are correctly loaded to and deleted from the GPU memory.
    * The drawer utilizes a context-dependent two pass drawing pipeline. For the first pass, tile composition
    * for a given TiledImage is always done using a canvas with a WebGL context. This allows tiles to be stitched
    * together without seams or artifacts, without requiring a tile source with overlap. If overlap is present,
    * overlapping pixels are discarded. The second pass copies all pixel data from the WebGL context onto an output
    * canvas with a Context2d context. This allows applications to have access to pixel data and other functionality
    * provided by Context2d, regardless of whether the CanvasDrawer or the WebGLDrawer is used. Certain options,
    * including compositeOperation, clip, croppingPolygons, and debugMode are implemented using Context2d operations;
    * in these scenarios, each TiledImage is drawn onto the output canvas immediately after the tile composition step
    * (pass 1). Otherwise, for efficiency, all TiledImages are copied over to the output canvas at once, after all
    * tiles have been composited for all images.
    * @param {Object} options - Options for this Drawer.
    * @param {OpenSeadragon.Viewer} options.viewer - The Viewer that owns this Drawer.
    * @param {OpenSeadragon.Viewport} options.viewport - Reference to Viewer viewport.
    * @param {Element} options.element - Parent element.
    * @param {Number} [options.debugGridColor] - See debugGridColor in {@link OpenSeadragon.Options} for details.
    * @param {Boolean} [options.unpackWithPremultipliedAlpha=true] - Whether to premultiply alpha when uploading image and canvas tiles.
    */
    OpenSeadragon.WebGLDrawer = class WebGLDrawer extends OpenSeadragon.DrawerBase{
        constructor(options){
           super(options);

            /**
             * The HTML element (canvas) that this drawer uses for drawing
             * @member {Element} canvas
             * @memberof OpenSeadragon.WebGLDrawer#
             */

            /**
             * The parent element of this Drawer instance, passed in when the Drawer was created.
             * The parent of {@link OpenSeadragon.WebGLDrawer#canvas}.
             * @member {Element} container
             * @memberof OpenSeadragon.WebGLDrawer#
             */

            // private members
            this._destroyed = false;
            /**
             * WebGL context manager instance
             * @member {WebglContextManager} _glContext
             * @memberof OpenSeadragon.WebGLDrawer#
             * @private
             */
            this._glContext = null;
            /**
             * Flag to enable/disable automatic WebGL context re-initialization on context loss.
             * When enabled, the drawer will attempt to recover from context exhaustion errors.
             * @member {Boolean} _enableContextRecovery
             * @memberof OpenSeadragon.WebGLDrawer#
             * @private
             */
            this._enableContextRecovery = true;
            this._firstPassInstanced = null;
            this._textureUnitIndices = null;
            this._instancedArrays = null;
            this._instancedArrayCapacity = 0;
            this._outputCanvas = null;
            this._outputContext = null;
            this._clippingCanvas = null;
            this._clippingContext = null;
            this._renderingCanvas = null;
            this._backupCanvasDrawer = null;

            // Per-batch scratch buffers, allocated once per context in _allocateBatchBuffers()
            // and reused for every tiled image of every frame.
            this._batchTexturePosition = null;
            this._batchTextures = null;
            this._batchMatrices = null;
            this._batchOpacities = null;

            this._canvasFallbackAllowed = this.viewer.drawerCandidates && this.viewer.drawerCandidates.includes('canvas');

            this._imageSmoothingEnabled = true; // will be updated by setImageSmoothingEnabled
            this._unpackWithPremultipliedAlpha = !!this.options.unpackWithPremultipliedAlpha;

            // Reject listening for the tile-drawing and tile-drawn events, which this drawer does not fire
            this.viewer.rejectEventHandler("tile-drawn", "The WebGLDrawer does not raise the tile-drawn event");
            this.viewer.rejectEventHandler("tile-drawing", "The WebGLDrawer does not raise the tile-drawing event");

            // this.viewer and this.canvas are part of the public DrawerBase API
            // and are defined by the parent DrawerBase class. Additional setup is done by
            // the private _setupCanvases and _setupRenderer functions.
            this._setupCanvases();
            this._setupRenderer();

            // ImageBitmap is texImage2D-uploadable directly and is the only format that can be decoded off the
            // main thread, so prefer it where the browser has it.
            this._supportedFormats = typeof createImageBitmap === 'function' ?
                ["context2d", "image", "imageBitmap"] :
                ["context2d", "image"];
            this.context = this._outputContext; // API required by tests
        }

        get defaultOptions() {
            return {
                // use detached cache: our type conversion will not collide (and does not have to preserve CPU data ref)
                usePrivateCache: true,
                // Upload textures during the tile invalidation routine instead of the drawing loop.
                // texImage2D of an <img>/ImageBitmap is a main-thread operation (it can force the deferred
                // image decode); doing it just in time stalled exactly the frames on which new tiles arrive.
                // If preloading has not caught up, getDataForRendering() still falls back to a synchronous
                // build, so no frame is ever dropped waiting for a texture.
                preloadCache: true,
                // The blend function expects premultiplied source colors.
                unpackWithPremultipliedAlpha: true,
            };
        }

        getSupportedDataFormats() {
            return this._supportedFormats;
        }

        // Public API required by all Drawer implementations
        /**
        * Clean up the renderer, removing all resources
        */
        destroy(){
            if(this._destroyed){
                return;
            }
            super.destroy();
            // Remove the resize handler to prevent memory leaks
            if (this._resizeHandler) {
                this.viewer.removeHandler("resize", this._resizeHandler);
                this._resizeHandler = null;
            }

            const gl = this._glContext ? this._glContext.getContext() : null;

            if (gl && this._firstPassInstanced) {
                gl.deleteBuffer(this._firstPassInstanced.bufferOutputPosition);
                gl.deleteBuffer(this._firstPassInstanced.bufferTexturePositionTL);
                gl.deleteBuffer(this._firstPassInstanced.bufferTexturePositionSize);
                gl.deleteBuffer(this._firstPassInstanced.bufferTransformMatrix);
                gl.deleteBuffer(this._firstPassInstanced.bufferOpacity);
                gl.deleteBuffer(this._firstPassInstanced.bufferTextureIndex);
                gl.deleteProgram(this._firstPassInstanced.shaderProgram);
            }
            this._firstPassInstanced = null;
            this._textureUnitIndices = null;
            this._instancedArrays = null;
            this._instancedArrayCapacity = 0;

            // Destroy WebGL context manager
            if (this._glContext) {
                this._glContext.destroy();
                this._glContext = null;
            }

            // make canvases 1 x 1 px and delete references
            if (this._renderingCanvas) {
                this._renderingCanvas.width = this._renderingCanvas.height = 1;
            }
            if (this._clippingCanvas) {
                this._clippingCanvas.width = this._clippingCanvas.height = 1;
            }
            if (this._outputCanvas) {
                this._outputCanvas.width = this._outputCanvas.height = 1;
            }
            this._renderingCanvas = null;
            this._clippingCanvas = this._clippingContext = null;
            this._outputCanvas = this._outputContext = null;
            this._batchTexturePosition = this._batchTextures = null;
            this._batchMatrices = this._batchOpacities = null;

            if(this._backupCanvasDrawer){
                this._backupCanvasDrawer.destroy();
                this._backupCanvasDrawer = null;
            }

            this.container.removeChild(this.canvas);
            if(this.viewer.drawer === this){
                this.viewer.drawer = null;
            }

            this.destroyInternalCache();

            // set our destroyed flag to true
            this._destroyed = true;
        }

        // Public API required by all Drawer implementations
        /**
        *
        * @returns {Boolean} true
        */
        canRotate(){
            return true;
        }

        // Public API required by all Drawer implementations
        /**
         * Functional test: true if WebGL is supported and the real first-pass shader pipeline
         * can render (same shaders/context path used at runtime). Uses a temp context and
         * WebglContextManager, draws known non-black pixels to an FBO, then readPixels.
         * @param {Object} options - Options for this drawer.
         * @returns {Boolean} true if WebGL is supported and the pipeline renders successfully
         */
        static isSupported(options){
            let contextManager = null;
            let testTexture = null;
            let gl = null;
            try {
                const size = 4;
                const canvas = document.createElement('canvas');
                canvas.width = size;
                canvas.height = size;
                if (!$.isFunction(canvas.getContext)) {
                    return false;
                }
                gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
                if (!gl) {
                    return false;
                }
                contextManager = new WebglContextManager({
                    renderingCanvas: canvas,
                    unpackWithPremultipliedAlpha: false,
                    imageSmoothingEnabled: true,
                    initShaderProgram: WebGLDrawer.initShaderProgram
                });
                if (!contextManager.getContext()) {
                    return false;
                }
                contextManager.setupRenderer(size, size);

                const firstPass = contextManager.getFirstPass();
                const glFrameBuffer = contextManager.getFrameBuffer();
                if (!firstPass || !glFrameBuffer) {
                    return false;
                }

                const maxTextures = contextManager.getMaxTextures();
                if (!maxTextures || maxTextures <= 0) {
                    return false;
                }

                const imageData = new ImageData(size, size);
                imageData.data[0] = 255;
                imageData.data[1] = 0;
                imageData.data[2] = 0;
                imageData.data[3] = 255;
                testTexture = contextManager.createTexture(imageData);
                if (!testTexture) {
                    return false;
                }

                const unitQuad = contextManager.makeQuadVertexBuffer(0, 1, 0, 1);
                gl.viewport(0, 0, size, size);
                gl.bindFramebuffer(gl.FRAMEBUFFER, glFrameBuffer);
                gl.clearColor(0, 0, 0, 0);
                gl.clear(gl.COLOR_BUFFER_BIT);
                gl.useProgram(firstPass.shaderProgram);

                gl.activeTexture(gl.TEXTURE0);
                gl.bindTexture(gl.TEXTURE_2D, testTexture);
                gl.bindBuffer(gl.ARRAY_BUFFER, firstPass.bufferTexturePosition);
                gl.bufferData(gl.ARRAY_BUFFER, unitQuad, gl.DYNAMIC_DRAW);
                const ndcMatrix = new Float32Array([2, 0, 0, 0, 2, 0, -1, -1, 1]);
                gl.uniformMatrix3fv(firstPass.uTransformMatrices[0], false, ndcMatrix);
                gl.uniform1fv(firstPass.uOpacities, new Float32Array([1]));

                gl.bindBuffer(gl.ARRAY_BUFFER, firstPass.bufferOutputPosition);
                gl.vertexAttribPointer(firstPass.aOutputPosition, 2, gl.FLOAT, false, 0, 0);
                gl.bindBuffer(gl.ARRAY_BUFFER, firstPass.bufferTexturePosition);
                gl.vertexAttribPointer(firstPass.aTexturePosition, 2, gl.FLOAT, false, 0, 0);
                gl.bindBuffer(gl.ARRAY_BUFFER, firstPass.bufferIndex);
                gl.vertexAttribPointer(firstPass.aIndex, 1, gl.FLOAT, false, 0, 0);

                gl.drawArrays(gl.TRIANGLES, 0, 6);

                const pixels = new Uint8Array(size * size * 4);
                gl.readPixels(0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
                const hasNonZero = pixels.some(v => v !== 0);
                if (!hasNonZero) {
                    $.console.warn('[WebGLDrawer.isSupported] Functional test failed: no non-zero pixels read back.');
                    return false;
                }
                return true;
            } catch (e) {
                $.console.warn('[WebGLDrawer.isSupported] Functional test failed:', e && e.message ? e.message : e);
                return false;
            } finally {
                try {
                    if (testTexture && contextManager) {
                        contextManager.deleteTexture(testTexture);
                    }
                    if (contextManager) {
                        contextManager.destroy();
                    } else if (gl) {
                        const ext = gl.getExtension('WEBGL_lose_context');
                        if (ext) {
                            ext.loseContext();
                        }
                    }
                } catch (cleanupErr) {
                    // ignore cleanup errors so we preserve the test result
                }
            }
        }

        /**
         *
         * @returns {string} 'webgl'
         */
        getType(){
            return 'webgl';
        }

        /**
         * Check if the drawer is using WebGL2
         * @returns {Boolean} true if WebGL2 is being used, false if WebGL1
         */
        isWebGL2(){
            return this._glContext ? this._glContext.isWebGL2() : false;
        }

        /**
         * Enable or disable automatic WebGL context re-initialization on context loss.
         * When enabled, the drawer will attempt to recover from context exhaustion errors
         * by re-initializing the WebGL context.
         * @param {Boolean} enabled - true to enable recovery, false to disable
         */
        setContextRecoveryEnabled(enabled) {
            this._enableContextRecovery = !!enabled;
        }

        /**
         * Check if context recovery is enabled
         * @returns {Boolean} true if recovery is enabled, false otherwise
         */
        isContextRecoveryEnabled() {
            return this._enableContextRecovery;
        }

        /**
         * @param {TiledImage} tiledImage the tiled image that is calling the function
         * @returns {Boolean} Whether this drawer requires enforcing minimum tile overlap to avoid showing seams.
         * @private
         */
        minimumOverlapRequired(tiledImage) {
            // return true if we cannot render with webgl, since the backup canvas drawer will be used.
            return tiledImage.hasIssue('webgl');
        }

        /**
        * create the HTML element (canvas in this case) that the image will be drawn into
        * @private
        * @returns {Element} the canvas to draw into
        */
        _createDrawingElement(){
            const canvas = $.makeNeutralElement("canvas");
            const viewportSize = this._calculateCanvasSize();
            canvas.width = viewportSize.x;
            canvas.height = viewportSize.y;
            return canvas;
        }

        /**
         * Get the backup renderer (CanvasDrawer) to use if data cannot be used by webgl
         * Lazy loaded
         * @private
         * @returns {CanvasDrawer}
         */
        _getBackupCanvasDrawer(){
            if(!this._backupCanvasDrawer){
                this._backupCanvasDrawer = this.viewer.requestDrawer('canvas', {mainDrawer: false});
                // Only the main drawer is handed the viewer option, so pass it on to the fallback as well.
                this._backupCanvasDrawer.setImageSmoothingEnabled(this._imageSmoothingEnabled);
                this._backupCanvasDrawer.canvas.style.setProperty('visibility', 'hidden');
                this._backupCanvasDrawer.getSupportedDataFormats = () => this._supportedFormats;
                this._backupCanvasDrawer.getDataToDraw = this.getDataToDraw.bind(this);
            }

            return this._backupCanvasDrawer;
        }

        //
        /**
         * Internal draw method, wrapped in a try/catch within draw()
         * @param {Array} tiledImages Array of TiledImage objects to draw
         * @param {Boolean} [isRetry=false] Internal flag to prevent infinite retry loops
         * @private
         */
        _draw(tiledImages, isRetry = false){
            const gl = this._glContext ? this._glContext.getContext() : null;
            if (!gl) {
                return;
            }
            const firstPass = this._glContext.getFirstPass();
            const secondPass = this._glContext.getSecondPass();
            const glFrameBuffer = this._glContext.getFrameBuffer();
            const renderToTexture = this._glContext.getRenderToTexture();
            // Check MAX_TEXTURE_IMAGE_UNITS - throw error if invalid (will be caught by the caller's try-catch).
            const maxTextures = this._glContext.getMaxTextures();
            if(maxTextures <= 0 || maxTextures === null || maxTextures === undefined){
                // For example, when viewers were created and not destroyed in the test suite, this error
                // occurred in the TravisCI tests, though it did not happen when testing locally either in
                // a browser or on the command line via grunt test.
                throw new Error(`WebGL error: bad value for gl parameter MAX_TEXTURE_IMAGE_UNITS (${maxTextures}). This could happen
                if too many contexts have been created and not released, or there is another problem with the graphics card.`);
            }
            this._allocateBatchBuffers();

            const bounds = this.viewport.getBoundsNoRotateWithMargins(true);
            const view = {
                bounds: bounds,
                center: new OpenSeadragon.Point(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2),
                rotation: this.viewport.getRotation(true) * Math.PI / 180
            };

            const flipMultiplier = this.viewport.flipped ? -1 : 1;
            // calculate view matrix for viewer
            const posMatrix = $.Mat3.makeTranslation(-view.center.x, -view.center.y);
            const scaleMatrix = $.Mat3.makeScaling(2 / view.bounds.width * flipMultiplier, -2 / view.bounds.height);
            const rotMatrix = $.Mat3.makeRotation(-view.rotation);
            const viewMatrix = scaleMatrix.multiply(rotMatrix).multiply(posMatrix);

            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.clear(gl.COLOR_BUFFER_BIT); // clear the back buffer

            // clear the output canvas
            this._outputContext.clearRect(0, 0, this._outputCanvas.width, this._outputCanvas.height);


            let renderingBufferHasImageData = false;

            //iterate over tiled images and draw each one using a two-pass rendering pipeline if needed
            tiledImages.forEach( (tiledImage, tiledImageIndex) => {

            if(tiledImage.getIssue('webgl')){
                // first, draw any data left in the rendering buffer onto the output canvas
                if(renderingBufferHasImageData){
                    this._outputContext.drawImage(this._renderingCanvas, 0, 0);
                    // clear the buffer
                    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                    gl.clear(gl.COLOR_BUFFER_BIT); // clear the back buffer
                    renderingBufferHasImageData = false;
                }

                // next, use the backup canvas drawer to draw the tiled image (if allowed)
                if(this._canvasFallbackAllowed){
                    const canvasDrawer = this._getBackupCanvasDrawer();
                    canvasDrawer.draw([tiledImage]);
                    this._outputContext.drawImage(canvasDrawer.canvas, 0, 0);
                }

            } else {
                const tilesToDraw = tiledImage.getTilesToDraw();

                if ( tiledImage.placeholderFillStyle && tiledImage._hasOpaqueTile === false ) {
                    this._drawPlaceholder(tiledImage);
                }

                if(tilesToDraw.length === 0 || tiledImage.getOpacity() === 0){
                    return;
                }
                const firstTile = tilesToDraw[0];

                const useContext2dPipeline = ( tiledImage.compositeOperation ||
                    this.viewer.compositeOperation ||
                    tiledImage._clip ||
                    tiledImage._croppingPolygons ||
                    tiledImage.debugMode
                );

                const useTwoPassRendering = useContext2dPipeline || (tiledImage.opacity < 1) || firstTile.tile.hasTransparency;

                // using the context2d pipeline requires a clean rendering (back) buffer to start
                if(useContext2dPipeline){
                    // if the rendering buffer has image data currently, write it to the output canvas now and clear it

                    if(renderingBufferHasImageData){
                        this._outputContext.drawImage(this._renderingCanvas, 0, 0);
                    }

                    // clear the buffer
                    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                    gl.clear(gl.COLOR_BUFFER_BIT); // clear the back buffer
                }

                // First rendering pass: compose tiles that make up this tiledImage
                gl.useProgram(firstPass.shaderProgram);

                // bind to the framebuffer for render-to-texture if using two-pass rendering, otherwise back buffer (null)
                if(useTwoPassRendering){
                    gl.bindFramebuffer(gl.FRAMEBUFFER, glFrameBuffer);
                    // clear the buffer to draw a new image
                    gl.clear(gl.COLOR_BUFFER_BIT);
                } else {
                    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                    // no need to clear, just draw on top of the existing pixels
                }

                let overallMatrix = viewMatrix;

                const imageRotation = tiledImage.getRotation(true);
                // if needed, handle the tiledImage being rotated
                if( imageRotation % 360 !== 0){
                    const imageRotationMatrix = $.Mat3.makeRotation(-imageRotation * Math.PI / 180);
                    const imageCenter = tiledImage.getBoundsNoRotate(true).getCenter();
                    const t1 = $.Mat3.makeTranslation(imageCenter.x, imageCenter.y);
                    const t2 = $.Mat3.makeTranslation(-imageCenter.x, -imageCenter.y);

                    // update the view matrix to account for this image's rotation
                    const localMatrix = t1.multiply(imageRotationMatrix).multiply(t2);
                    overallMatrix = viewMatrix.multiply(localMatrix);
                }

                if (this.isWebGL2() && this._firstPassInstanced) {
                    this._drawTilesInstanced(tilesToDraw, tiledImage, overallMatrix, maxTextures);
                } else {
                    this._drawTilesBatched(tilesToDraw, tiledImage, overallMatrix, maxTextures);

                }

                if(useTwoPassRendering){
                    // Second rendering pass: Render the tiled image from the framebuffer into the back buffer
                    gl.useProgram(secondPass.shaderProgram);

                    // set the rendering target to the back buffer (null)
                    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

                    // bind the rendered texture from the first pass to use during this second pass
                    gl.activeTexture(gl.TEXTURE0);
                    gl.bindTexture(gl.TEXTURE_2D, renderToTexture);

                    // set opacity to the value for the current tiledImage
                    gl.uniform1f(secondPass.uOpacityMultiplier, tiledImage.opacity);

                    // bind buffers and set attributes before calling gl.drawArrays
                    gl.bindBuffer(gl.ARRAY_BUFFER, secondPass.bufferTexturePosition);
                    gl.vertexAttribPointer(secondPass.aTexturePosition, 2, gl.FLOAT, false, 0, 0);
                    gl.bindBuffer(gl.ARRAY_BUFFER, secondPass.bufferOutputPosition);
                    gl.vertexAttribPointer(secondPass.aOutputPosition, 2, gl.FLOAT, false, 0, 0);

                    // Draw the quad (two triangles)
                    gl.drawArrays(gl.TRIANGLES, 0, 6);

                }

                renderingBufferHasImageData = true;

                if(useContext2dPipeline){
                    // draw from the rendering canvas onto the output canvas, clipping/cropping if needed.
                    this._applyContext2dPipeline(tiledImage, tilesToDraw, tiledImageIndex);
                    renderingBufferHasImageData = false;
                    // clear the buffer
                    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                    gl.clear(gl.COLOR_BUFFER_BIT); // clear the back buffer
                }

                // after drawing the first TiledImage, fire the tiled-image-drawn event (for testing)
                if(tiledImageIndex === 0){
                    this._raiseTiledImageDrawnEvent(tiledImage, tilesToDraw.map(info=>info.tile));
                }
            }

            });

            if(renderingBufferHasImageData){
                this._outputContext.drawImage(this._renderingCanvas, 0, 0);
            }
        }
        /**
        *
        * @param {Array} tiledImages Array of TiledImage objects to draw
        * @param {Boolean} [isRetry=false] Internal flag to prevent infinite retry loops
        */
        draw(tiledImages, isRetry = false){
            try {
                this._draw(tiledImages, isRetry);
            } catch (error) {
                // Handle WebGL context errors that occur at any point during the draw operation
                if (this._isWebGLContextError(error)) {
                    // Try recovery if enabled and not a retry
                    if (this._enableContextRecovery && !isRetry) {
                        $.console.warn('WebGL context error detected during draw operation, attempting to recreate context...', error);
                        const recreatedDrawer = this._recreateContext();
                        if (recreatedDrawer) {
                            $.console.info('WebGL context recreated successfully, retrying draw operation');
                            // Raise event for successful recovery
                            if (this.viewer) {
                                /**
                                 * Raised when the WebGL drawer successfully recovers from a context loss.
                                 *
                                 * @event webgl-context-recovered
                                 * @memberof OpenSeadragon.Viewer
                                 * @type {object}
                                 * @property {OpenSeadragon.Viewer} eventSource - A reference to the Viewer which raised the event.
                                 * @property {OpenSeadragon.WebGLDrawer} drawer - The drawer instance (same instance, context recreated).
                                 * @property {Error} error - The original error that triggered the recovery.
                                 * @property {?Object} userData - Arbitrary subscriber-defined object.
                                 */
                                this.viewer.raiseEvent('webgl-context-recovered', {
                                    drawer: this,
                                    error: error
                                });
                            }
                            // Retry draw on same instance
                            this.draw(tiledImages, true);
                        } else {
                            // Recovery attempted but failed - fall back to canvas drawer (if allowed)
                            this._fallbackToCanvasDrawer(error, tiledImages);
                        }
                    } else {
                        // Recovery disabled or retry - fall back only when recovery was enabled (retry case)
                        if (this._enableContextRecovery) {
                            this._fallbackToCanvasDrawer(error, tiledImages); // will only happen if canvas fallback is allowed
                        } else {
                            throw error;
                        }
                    }
                } else {
                    // Not a WebGL context error - re-throw
                    throw error;
                }
            }
        }

        // Public API required by all Drawer implementations
        /**
        * Sets whether image smoothing is enabled or disabled
        * @param {Boolean} enabled If true, uses gl.LINEAR as the TEXTURE_MIN_FILTER and TEXTURE_MAG_FILTER,
        *   otherwise gl.NEAREST. Applies to the tile textures, to the render-to-texture target sampled by
        *   the second rendering pass, to the 2d contexts used for compositing, and to the fallback drawer.
        */
        setImageSmoothingEnabled(enabled){
            enabled = !!enabled;
            if( this._imageSmoothingEnabled !== enabled ){
                this._imageSmoothingEnabled = enabled;
                if (this._glContext) {
                    this._glContext.setImageSmoothingEnabled(enabled);
                }
                this._applyOutputSmoothing();
                if (this._backupCanvasDrawer) {
                    this._backupCanvasDrawer.setImageSmoothingEnabled(enabled);
                }
                this.setInternalCacheNeedsRefresh();
                this.viewer.forceRedraw();
            }
        }

        /**
         * Mirror the smoothing setting onto the 2d contexts this drawer composites through, so that they
         * behave like the CanvasDrawer contexts do.
         * @private
         */
        _applyOutputSmoothing(){
            const contexts = [this._outputContext, this._clippingContext];
            for (const context of contexts) {
                if (context) {
                    context.msImageSmoothingEnabled = this._imageSmoothingEnabled;
                    context.imageSmoothingEnabled = this._imageSmoothingEnabled;
                }
            }
        }

        /**
        * Sets whether textures are unpacked with premultiplied alpha
        * @param {Boolean} enabled If true, sets gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL to true.
        */
        setUnpackWithPremultipliedAlpha(enabled){
            if (this._unpackWithPremultipliedAlpha !== enabled){
                this._unpackWithPremultipliedAlpha = enabled;
                if (this._glContext) {
                    this._glContext.setUnpackWithPremultipliedAlpha(enabled);
                }
                this.setInternalCacheNeedsRefresh();
                this.viewer.forceRedraw();
            }
        }

        /**
        * Draw a rect onto the output canvas for debugging purposes
        * @param {OpenSeadragon.Rect} rect
        */
        drawDebuggingRect(rect){
            const context = this._outputContext;
            context.save();
            context.lineWidth = 2 * $.pixelDensityRatio;
            context.strokeStyle = this.debugGridColor[0];
            context.fillStyle = this.debugGridColor[0];

            context.strokeRect(
                rect.x * $.pixelDensityRatio,
                rect.y * $.pixelDensityRatio,
                rect.width * $.pixelDensityRatio,
                rect.height * $.pixelDensityRatio
            );

            context.restore();
        }

        /**
        * Draw data from the rendering canvas onto the output canvas, with clipping,
        * cropping and/or debug info as requested.
        * @private
        * @param {OpenSeadragon.TiledImage} tiledImage - the tiledImage to draw
        * @param {Array} tilesToDraw - array of objects containing tiles that were drawn
        */
        _applyContext2dPipeline(tiledImage, tilesToDraw, tiledImageIndex){
            // composite onto the output canvas, clipping if necessary
            this._outputContext.save();

            // set composite operation; ignore for first image drawn
            this._outputContext.globalCompositeOperation = tiledImageIndex === 0 ? null : tiledImage.compositeOperation || this.viewer.compositeOperation;
            if(tiledImage._croppingPolygons || tiledImage._clip){
                this._renderToClippingCanvas(tiledImage);
                this._outputContext.drawImage(this._clippingCanvas, 0, 0);

            } else {
                this._outputContext.drawImage(this._renderingCanvas, 0, 0);
            }
            this._outputContext.restore();
            if(tiledImage.debugMode){
                const flipped = this.viewer.viewport.getFlip();
                if(flipped){
                    this._flip();
                }
                this._drawDebugInfo(tilesToDraw, tiledImage, flipped);
                if(flipped){
                    this._flip();
                }
            }


        }

        // private
        _getTileData(tile, tiledImage, textureInfo, viewMatrix, index, texturePositionArray, textureDataArray, matrixArray, opacityArray){

            const texture = textureInfo.texture;
            const textureQuad = textureInfo.position;
            const overlapFraction = textureInfo.overlapFraction;

            // set the position of this texture
            texturePositionArray.set(textureQuad, index * 12);

            // compute offsets that account for tile overlap; needed for calculating the transform matrix appropriately
            const xOffset = tile.positionedBounds.width * overlapFraction.x;
            const yOffset = tile.positionedBounds.height * overlapFraction.y;
            const x = tile.positionedBounds.x + (tile.x === 0 ? 0 : xOffset);
            const y = tile.positionedBounds.y + (tile.y === 0 ? 0 : yOffset);
            const right = tile.positionedBounds.x + tile.positionedBounds.width - (tile.isRightMost ? 0 : xOffset);
            const bottom = tile.positionedBounds.y + tile.positionedBounds.height - (tile.isBottomMost ? 0 : yOffset);

            const model = new $.Mat3([
                right - x, 0, 0, // right - x = width
                0, bottom - y, 0, // bottom - y = height
                x, y, 1
            ]);

            if (tile.flipped) {
                // For documentation:
                // // flip the tile around the center of the unit quad
                // let t1 = $.Mat3.makeTranslation(0.5, 0);
                // let t2 = $.Mat3.makeTranslation(-0.5, 0);
                //
                // // update the view matrix to account for this image's rotation
                // let localMatrix = t1.multiply($.Mat3.makeScaling(-1, 1)).multiply(t2);
                // matrix = matrix.multiply(localMatrix);

                //Optimized: this works since matrix only contains main diagonal values & translation
                model.scaleAndTranslateSelf(-1, 1, 1, 0);
            }

            model.scaleAndTranslateOtherSetSelf(viewMatrix);
            opacityArray[index] = tile.opacity;
            textureDataArray[index] = texture;
            matrixArray[index] = model.values;
        }

        // private
        _getTextureUnitIndices(count) {
            if (!this._textureUnitIndices || this._textureUnitIndices.length < count) {
                const start = this._textureUnitIndices ? this._textureUnitIndices.length : 0;
                const textureUnitIndices = new Int32Array(count);
                if (this._textureUnitIndices) {
                    textureUnitIndices.set(this._textureUnitIndices);
                }
                for (let i = start; i < count; i++) {
                    textureUnitIndices[i] = i;
                }
                this._textureUnitIndices = textureUnitIndices;
            }
            return this._textureUnitIndices.subarray(0, count);
        }

        // private
        _ensureInstancedArrays(capacity) {
            if (this._instancedArrays && this._instancedArrayCapacity >= capacity) {
                return this._instancedArrays;
            }

            this._instancedArrayCapacity = capacity;
            this._instancedArrays = {
                texturePositionTLArray: new Float32Array(capacity * 2),
                texturePositionSizeArray: new Float32Array(capacity * 2),
                transformMatrixArray: new Float32Array(capacity * 9),
                opacityArray: new Float32Array(capacity),
                textureIndexArray: new Float32Array(capacity),
                textureDataArray: new Array(capacity)
            };

            return this._instancedArrays;
        }

        // private
        _bindTileTextures(textureDataArray, drawCount) {
            const gl = this._glContext ? this._glContext.getContext() : null;
            if (!gl) {
                return;
            }

            for (let i = 0; i < drawCount; i++) {
                gl.activeTexture(gl.TEXTURE0 + i);
                gl.bindTexture(gl.TEXTURE_2D, textureDataArray[i]);
            }
        }

        // private
        _resetInstancedAttributeDivisors(pass) {
            const gl = this._glContext ? this._glContext.getContext() : null;
            if (!gl || !pass) {
                return;
            }

            gl.vertexAttribDivisor(pass.aTexturePositionTL, 0);
            gl.vertexAttribDivisor(pass.aTexturePositionSize, 0);
            gl.vertexAttribDivisor(pass.aTransformCol0, 0);
            gl.vertexAttribDivisor(pass.aTransformCol1, 0);
            gl.vertexAttribDivisor(pass.aTransformCol2, 0);
            gl.vertexAttribDivisor(pass.aOpacity, 0);
            gl.vertexAttribDivisor(pass.aTextureIndex, 0);
        }

        // private
        // WebGL1 batched rendering path (original implementation)
        _drawTilesBatched(tilesToDraw, tiledImage, overallMatrix, maxTextures){
            const gl = this._glContext ? this._glContext.getContext() : null;
            const firstPass = this._glContext ? this._glContext.getFirstPass() : null;
            if (!gl || !firstPass) {
                return;
            }

            this._allocateBatchBuffers();
            const texturePositionArray = this._batchTexturePosition;
            const textureDataArray = this._batchTextures;
            const matrixArray = this._batchMatrices;
            const opacityArray = this._batchOpacities;
            let drawCount = 0;

            // Use the non-instanced first pass shader
            gl.useProgram(firstPass.shaderProgram);

            // iterate over tiles and add data for each one to the buffers
            for(let tileIndex = 0; tileIndex < tilesToDraw.length; tileIndex++){
                const tile = tilesToDraw[tileIndex].tile;
                const textureInfo = this.getDataToDraw(tile);

                if (textureInfo && textureInfo.texture) {
                    this._getTileData(tile, tiledImage, textureInfo, overallMatrix, drawCount, texturePositionArray, textureDataArray, matrixArray, opacityArray);
                    drawCount++;
                }

                if( drawCount === maxTextures || (tileIndex === tilesToDraw.length - 1 && drawCount > 0)){
                    // We've filled up the buffers: time to draw this set of tiles

                    this._bindTileTextures(textureDataArray, drawCount);

                    // set the buffer data for the texture coordinates to use for each tile
                    gl.bindBuffer(gl.ARRAY_BUFFER, firstPass.bufferTexturePosition);
                    gl.bufferData(gl.ARRAY_BUFFER, texturePositionArray.subarray(0, drawCount * 12), gl.DYNAMIC_DRAW);

                    // set the transform matrix uniform for each tile
                    for (let index = 0; index < drawCount; index++) {
                        gl.uniformMatrix3fv(firstPass.uTransformMatrices[index], false, matrixArray[index]);
                    }
                    // set the opacity uniform for each tile
                    gl.uniform1fv(firstPass.uOpacities, opacityArray.subarray(0, drawCount));

                    // bind vertex buffers and (re)set attributes before calling gl.drawArrays()
                    gl.bindBuffer(gl.ARRAY_BUFFER, firstPass.bufferOutputPosition);
                    gl.vertexAttribPointer(firstPass.aOutputPosition, 2, gl.FLOAT, false, 0, 0);

                    gl.bindBuffer(gl.ARRAY_BUFFER, firstPass.bufferTexturePosition);
                    gl.vertexAttribPointer(firstPass.aTexturePosition, 2, gl.FLOAT, false, 0, 0);

                    gl.bindBuffer(gl.ARRAY_BUFFER, firstPass.bufferIndex);
                    gl.vertexAttribPointer(firstPass.aIndex, 1, gl.FLOAT, false, 0, 0);

                    // Draw! 6 vertices per tile (2 triangles per rectangle)
                    gl.drawArrays(gl.TRIANGLES, 0, 6 * drawCount);
                    drawCount = 0;
                }
            }
        }

        // private
        // WebGL2 instanced rendering path - draws multiple tiles with a single drawArraysInstanced() call
        _drawTilesInstanced(tilesToDraw, tiledImage, overallMatrix, maxTextures){
            const gl = this._glContext ? this._glContext.getContext() : null;
            const pass = this._firstPassInstanced;
            if (!gl || !pass) {
                return;
            }

            // Use the instanced shader program
            gl.useProgram(pass.shaderProgram);

            // Re-set the texture unit indices (in case they were cleared by another shader)
            gl.uniform1iv(pass.uImages, this._getTextureUnitIndices(maxTextures));

            const arrays = this._ensureInstancedArrays(maxTextures);
            const texturePositionTLArray = arrays.texturePositionTLArray;
            const texturePositionSizeArray = arrays.texturePositionSizeArray;
            const transformMatrixArray = arrays.transformMatrixArray;
            const opacityArray = arrays.opacityArray;
            const textureIndexArray = arrays.textureIndexArray;
            const textureDataArray = arrays.textureDataArray;
            let drawCount = 0;

            try {
                for(let tileIndex = 0; tileIndex < tilesToDraw.length; tileIndex++){
                    const tile = tilesToDraw[tileIndex].tile;
                    const textureInfo = this.getDataToDraw(tile);

                    if (textureInfo && textureInfo.texture) {
                        this._getTileDataInstanced(tile, tiledImage, textureInfo, overallMatrix, drawCount,
                            texturePositionTLArray, texturePositionSizeArray, transformMatrixArray,
                            opacityArray, textureIndexArray, textureDataArray);
                        drawCount++;
                    }

                    if( drawCount === maxTextures || (tileIndex === tilesToDraw.length - 1 && drawCount > 0)){
                        this._bindTileTextures(textureDataArray, drawCount);

                        gl.bindBuffer(gl.ARRAY_BUFFER, pass.bufferTexturePositionTL);
                        gl.bufferData(gl.ARRAY_BUFFER, texturePositionTLArray.subarray(0, drawCount * 2), gl.DYNAMIC_DRAW);
                        gl.vertexAttribPointer(pass.aTexturePositionTL, 2, gl.FLOAT, false, 0, 0);
                        gl.vertexAttribDivisor(pass.aTexturePositionTL, 1);

                        gl.bindBuffer(gl.ARRAY_BUFFER, pass.bufferTexturePositionSize);
                        gl.bufferData(gl.ARRAY_BUFFER, texturePositionSizeArray.subarray(0, drawCount * 2), gl.DYNAMIC_DRAW);
                        gl.vertexAttribPointer(pass.aTexturePositionSize, 2, gl.FLOAT, false, 0, 0);
                        gl.vertexAttribDivisor(pass.aTexturePositionSize, 1);

                        gl.bindBuffer(gl.ARRAY_BUFFER, pass.bufferTransformMatrix);
                        gl.bufferData(gl.ARRAY_BUFFER, transformMatrixArray.subarray(0, drawCount * 9), gl.DYNAMIC_DRAW);
                        gl.vertexAttribPointer(pass.aTransformCol0, 3, gl.FLOAT, false, 36, 0);
                        gl.vertexAttribDivisor(pass.aTransformCol0, 1);
                        gl.vertexAttribPointer(pass.aTransformCol1, 3, gl.FLOAT, false, 36, 12);
                        gl.vertexAttribDivisor(pass.aTransformCol1, 1);
                        gl.vertexAttribPointer(pass.aTransformCol2, 3, gl.FLOAT, false, 36, 24);
                        gl.vertexAttribDivisor(pass.aTransformCol2, 1);

                        gl.bindBuffer(gl.ARRAY_BUFFER, pass.bufferOpacity);
                        gl.bufferData(gl.ARRAY_BUFFER, opacityArray.subarray(0, drawCount), gl.DYNAMIC_DRAW);
                        gl.vertexAttribPointer(pass.aOpacity, 1, gl.FLOAT, false, 0, 0);
                        gl.vertexAttribDivisor(pass.aOpacity, 1);

                        gl.bindBuffer(gl.ARRAY_BUFFER, pass.bufferTextureIndex);
                        gl.bufferData(gl.ARRAY_BUFFER, textureIndexArray.subarray(0, drawCount), gl.DYNAMIC_DRAW);
                        gl.vertexAttribPointer(pass.aTextureIndex, 1, gl.FLOAT, false, 0, 0);
                        gl.vertexAttribDivisor(pass.aTextureIndex, 1);

                        gl.bindBuffer(gl.ARRAY_BUFFER, pass.bufferOutputPosition);
                        gl.vertexAttribPointer(pass.aOutputPosition, 2, gl.FLOAT, false, 0, 0);

                        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, drawCount);
                        drawCount = 0;
                    }
                }
            } finally {
                this._resetInstancedAttributeDivisors(pass);
            }
        }

        // private
        // Prepare tile data for instanced rendering
        _getTileDataInstanced(tile, tiledImage, textureInfo, viewMatrix, index,
            texturePositionTLArray, texturePositionSizeArray, transformMatrixArray,
            opacityArray, textureIndexArray, textureDataArray){

            const texture = textureInfo.texture;
            const textureQuad = textureInfo.position;
            const overlapFraction = textureInfo.overlapFraction;

            // Extract texture coordinates from the quad
            // textureQuad format from _makeQuadVertexBuffer(left, right, top, bottom):
            // [left,bottom, right,bottom, left,top, left,top, right,bottom, right,top]
            // So: [0,1]=BL, [2,3]=BR, [4,5]=TL, [6,7]=TL, [8,9]=BR, [10,11]=TR
            // We need TL (left,top) and BR (right,bottom)
            const tlX = textureQuad[4];  // left
            const tlY = textureQuad[5];  // top
            const brX = textureQuad[2];  // right
            const brY = textureQuad[3];  // bottom

            texturePositionTLArray[index * 2] = tlX;
            texturePositionTLArray[index * 2 + 1] = tlY;
            texturePositionSizeArray[index * 2] = brX - tlX;     // width
            texturePositionSizeArray[index * 2 + 1] = brY - tlY; // height

            // compute offsets that account for tile overlap
            const xOffset = tile.positionedBounds.width * overlapFraction.x;
            const yOffset = tile.positionedBounds.height * overlapFraction.y;
            const x = tile.positionedBounds.x + (tile.x === 0 ? 0 : xOffset);
            const y = tile.positionedBounds.y + (tile.y === 0 ? 0 : yOffset);
            const right = tile.positionedBounds.x + tile.positionedBounds.width - (tile.isRightMost ? 0 : xOffset);
            const bottom = tile.positionedBounds.y + tile.positionedBounds.height - (tile.isBottomMost ? 0 : yOffset);

            const model = new $.Mat3([
                right - x, 0, 0,
                0, bottom - y, 0,
                x, y, 1
            ]);

            if (tile.flipped) {
                model.scaleAndTranslateSelf(-1, 1, 1, 0);
            }

            model.scaleAndTranslateOtherSetSelf(viewMatrix);

            // Store the matrix values
            transformMatrixArray.set(model.values, index * 9);

            opacityArray[index] = tile.opacity;
            textureIndexArray[index] = index; // Use the index as texture unit
            textureDataArray[index] = texture;
        }

        // private
        _setupRenderer(){
            if(!this._glContext || !this._glContext.getContext()){
                $.console.error('_setupCanvases must be called before _setupRenderer');
                return;
            }
            this._glContext.setupRenderer(this._renderingCanvas.width, this._renderingCanvas.height);
            this._allocateBatchBuffers();
            this._firstPassInstanced = null;
            this._makeFirstPassInstancedShaderProgram();
        }
        // private
        // Creates an instanced rendering shader program for WebGL2
        // Uses drawArraysInstanced() to draw multiple tiles with a single draw call
        _makeFirstPassInstancedShaderProgram(){
            if (!this.isWebGL2()) {
                return;
            }

            try {
                const gl = this._glContext.getContext();
                const numTextures = this._glContext.getMaxTextures();
                const unitQuad = this._glContext.getUnitQuad();

                const vertexShaderProgram = `#version 300 es
// Per-vertex attributes (the unit quad - same for all instances)
in vec2 a_output_position;

// Per-instance attributes (different for each tile)
in vec2 a_texture_position_tl;
in vec2 a_texture_position_size;
in vec3 a_transform_col0;
in vec3 a_transform_col1;
in vec3 a_transform_col2;
in float a_opacity;
in float a_texture_index;

out vec2 v_texture_position;
out float v_texture_index;
out float v_opacity;

void main() {
    // Reconstruct the transform matrix from its columns
    mat3 transform = mat3(a_transform_col0, a_transform_col1, a_transform_col2);

    // Transform the unit quad position to clip space
    gl_Position = vec4(transform * vec3(a_output_position, 1.0), 1.0);

    // Compute texture coordinates
    v_texture_position = a_texture_position_tl + a_output_position * a_texture_position_size;
    v_texture_index = a_texture_index;
    v_opacity = a_opacity;
}
`;

            // Generate texture lookup conditionals at compile time
            // This avoids the "array index for samplers must be constant integral expressions" error
            const makeTextureConditionals = () => {
                return [...Array(numTextures).keys()].map(index =>
                    `${index > 0 ? 'else ' : ''}if(int(v_texture_index) == ${index}) { color = texture(u_images[${index}], v_texture_position); }`
                ).join('\n    ');
            };

            // GLSL ES 3.0 fragment shader
            const fragmentShaderProgram = `#version 300 es
precision mediump float;

uniform sampler2D u_images[${numTextures}];

in vec2 v_texture_position;
in float v_texture_index;
in float v_opacity;

out vec4 fragColor;

void main() {
    vec4 color = vec4(0.0);
    ${makeTextureConditionals()}
    fragColor = color * v_opacity;
}
`;

            const program = this.constructor.initShaderProgram(gl, vertexShaderProgram, fragmentShaderProgram);
            gl.useProgram(program);

            this._firstPassInstanced = {
                shaderProgram: program,
                // Per-vertex attribute (the unit quad)
                aOutputPosition: gl.getAttribLocation(program, 'a_output_position'),
                // Per-instance attributes
                aTexturePositionTL: gl.getAttribLocation(program, 'a_texture_position_tl'),
                aTexturePositionSize: gl.getAttribLocation(program, 'a_texture_position_size'),
                aTransformCol0: gl.getAttribLocation(program, 'a_transform_col0'),
                aTransformCol1: gl.getAttribLocation(program, 'a_transform_col1'),
                aTransformCol2: gl.getAttribLocation(program, 'a_transform_col2'),
                aOpacity: gl.getAttribLocation(program, 'a_opacity'),
                aTextureIndex: gl.getAttribLocation(program, 'a_texture_index'),
                // Uniforms
                uImages: gl.getUniformLocation(program, 'u_images'),
                // Buffers
                bufferOutputPosition: gl.createBuffer(),      // Per-vertex: unit quad
                bufferTexturePositionTL: gl.createBuffer(),   // Per-instance: texture top-left
                bufferTexturePositionSize: gl.createBuffer(), // Per-instance: texture size
                bufferTransformMatrix: gl.createBuffer(),     // Per-instance: transform matrices (9 floats each)
                bufferOpacity: gl.createBuffer(),             // Per-instance: opacities
                bufferTextureIndex: gl.createBuffer(),        // Per-instance: texture indices
            };

            // Set up texture unit indices
            gl.uniform1iv(this._firstPassInstanced.uImages, this._getTextureUnitIndices(numTextures));

            // Set up the unit quad buffer (per-vertex, shared by all instances)
            gl.bindBuffer(gl.ARRAY_BUFFER, this._firstPassInstanced.bufferOutputPosition);
            gl.bufferData(gl.ARRAY_BUFFER, unitQuad, gl.STATIC_DRAW);
            gl.enableVertexAttribArray(this._firstPassInstanced.aOutputPosition);
            gl.vertexAttribPointer(this._firstPassInstanced.aOutputPosition, 2, gl.FLOAT, false, 0, 0);

            // Enable per-instance attributes (data will be set at draw time)
            // These use vertexAttribDivisor to advance once per instance

            // Texture position top-left (vec2)
            gl.bindBuffer(gl.ARRAY_BUFFER, this._firstPassInstanced.bufferTexturePositionTL);
            gl.enableVertexAttribArray(this._firstPassInstanced.aTexturePositionTL);
            gl.vertexAttribPointer(this._firstPassInstanced.aTexturePositionTL, 2, gl.FLOAT, false, 0, 0);
            gl.vertexAttribDivisor(this._firstPassInstanced.aTexturePositionTL, 1);

            // Texture position size (vec2)
            gl.bindBuffer(gl.ARRAY_BUFFER, this._firstPassInstanced.bufferTexturePositionSize);
            gl.enableVertexAttribArray(this._firstPassInstanced.aTexturePositionSize);
            gl.vertexAttribPointer(this._firstPassInstanced.aTexturePositionSize, 2, gl.FLOAT, false, 0, 0);
            gl.vertexAttribDivisor(this._firstPassInstanced.aTexturePositionSize, 1);

            // Transform matrix columns (3 vec3 attributes from a single buffer)
            gl.bindBuffer(gl.ARRAY_BUFFER, this._firstPassInstanced.bufferTransformMatrix);
            // Column 0
            gl.enableVertexAttribArray(this._firstPassInstanced.aTransformCol0);
            gl.vertexAttribPointer(this._firstPassInstanced.aTransformCol0, 3, gl.FLOAT, false, 36, 0);
            gl.vertexAttribDivisor(this._firstPassInstanced.aTransformCol0, 1);
            // Column 1
            gl.enableVertexAttribArray(this._firstPassInstanced.aTransformCol1);
            gl.vertexAttribPointer(this._firstPassInstanced.aTransformCol1, 3, gl.FLOAT, false, 36, 12);
            gl.vertexAttribDivisor(this._firstPassInstanced.aTransformCol1, 1);
            // Column 2
            gl.enableVertexAttribArray(this._firstPassInstanced.aTransformCol2);
            gl.vertexAttribPointer(this._firstPassInstanced.aTransformCol2, 3, gl.FLOAT, false, 36, 24);
            gl.vertexAttribDivisor(this._firstPassInstanced.aTransformCol2, 1);

            // Opacity (float)
            gl.bindBuffer(gl.ARRAY_BUFFER, this._firstPassInstanced.bufferOpacity);
            gl.enableVertexAttribArray(this._firstPassInstanced.aOpacity);
            gl.vertexAttribPointer(this._firstPassInstanced.aOpacity, 1, gl.FLOAT, false, 0, 0);
            gl.vertexAttribDivisor(this._firstPassInstanced.aOpacity, 1);

            // Texture index (float, will be converted to int in shader)
            gl.bindBuffer(gl.ARRAY_BUFFER, this._firstPassInstanced.bufferTextureIndex);
            gl.enableVertexAttribArray(this._firstPassInstanced.aTextureIndex);
            gl.vertexAttribPointer(this._firstPassInstanced.aTextureIndex, 1, gl.FLOAT, false, 0, 0);
            gl.vertexAttribDivisor(this._firstPassInstanced.aTextureIndex, 1);

            this._resetInstancedAttributeDivisors(this._firstPassInstanced);

            } catch (e) {
                // If instanced shader setup fails, we'll fall back to batched rendering
                $.console.warn('[WebGL2] Instanced rendering initialization failed, falling back to batched rendering:', e.message || e);
                this._firstPassInstanced = null;
            }
        }

        /**
         * (Re)allocate the scratch buffers used to stage one batch of tiles. Sized by the context's
         * texture unit count, which only changes when the context is recreated.
         * @private
         */
        _allocateBatchBuffers(){
            const maxTextures = this._glContext ? this._glContext.getMaxTextures() : 0;
            if (maxTextures <= 0 || (this._batchTextures && this._batchTextures.length === maxTextures)) {
                return;
            }
            this._batchTexturePosition = new Float32Array(maxTextures * 12); // 6 vertices (2 triangles) x 2 coordinates per vertex
            this._batchTextures = new Array(maxTextures).fill(null);
            this._batchMatrices = new Array(maxTextures).fill(ZERO_MATRIX);
            this._batchOpacities = new Float32Array(maxTextures);

        }


        // private
        _resizeRenderer(){
            if(!this._glContext){
                return;
            }
            this._glContext.resizeRenderer(this._renderingCanvas.width, this._renderingCanvas.height);
        }

        // private
        _setupCanvases(){
            const _this = this;

            this._outputCanvas = this.canvas; //output canvas
            this._outputContext = this._outputCanvas.getContext('2d');

            this._renderingCanvas = document.createElement('canvas');

            this._clippingCanvas = document.createElement('canvas');
            this._clippingContext = this._clippingCanvas.getContext('2d');
            this._renderingCanvas.width = this._clippingCanvas.width = this._outputCanvas.width;
            this._renderingCanvas.height = this._clippingCanvas.height = this._outputCanvas.height;
            this._applyOutputSmoothing();

            // Create WebGL context manager
            this._glContext = new WebglContextManager({
                renderingCanvas: this._renderingCanvas,
                unpackWithPremultipliedAlpha: this._unpackWithPremultipliedAlpha,
                imageSmoothingEnabled: this._imageSmoothingEnabled,
                initShaderProgram: this.constructor.initShaderProgram
            });

            this._resizeHandler = function(){

                if(_this._outputCanvas !== _this.viewer.drawer.canvas){
                    _this._outputCanvas.style.width = _this.viewer.drawer.canvas.clientWidth + 'px';
                    _this._outputCanvas.style.height = _this.viewer.drawer.canvas.clientHeight + 'px';
                }

                const viewportSize = _this._calculateCanvasSize();
                if( _this._outputCanvas.width !== viewportSize.x ||
                    _this._outputCanvas.height !== viewportSize.y ) {
                    _this._outputCanvas.width = viewportSize.x;
                    _this._outputCanvas.height = viewportSize.y;
                }

                _this._renderingCanvas.style.width = _this._outputCanvas.clientWidth + 'px';
                _this._renderingCanvas.style.height = _this._outputCanvas.clientHeight + 'px';
                _this._renderingCanvas.width = _this._clippingCanvas.width = _this._outputCanvas.width;
                _this._renderingCanvas.height = _this._clippingCanvas.height = _this._outputCanvas.height;
                // resizing a canvas resets its 2d context state, smoothing included
                _this._applyOutputSmoothing();

                // important - update the size of the rendering viewport!
                _this._resizeRenderer();
            };

            //make the additional canvas elements mirror size changes to the output canvas
            this.viewer.addHandler("resize", this._resizeHandler);
        }


        /**
         * Check if an error is related to WebGL context issues.
         * @param {Error} error - The error to check
         * @returns {Boolean} true if the error is a WebGL context error, false otherwise
         * @private
         */
        _isWebGLContextError(error) {
            if (!error || !error.message) {
                return false;
            }
            const message = error.message.toLowerCase();
            return message.includes('max_texture_image_units') ||
                   (message.includes('webgl') && ((message.includes('context') || message.includes('lost') || message.includes('invalid'))));
        }

        /**
         * Recreate the WebGL context when it has been lost or exhausted.
         * This method recreates only the WebglContextManager, preserving the drawer instance
         * and all drawer state (canvases, options, cache, etc.).
         * @returns {OpenSeadragon.WebGLDrawer|null} The same drawer instance if successful, null otherwise
         * @private
         */
        _recreateContext() {
            if (this._destroyed) {
                return null;
            }

            try {
                // Store old canvas properties
                const oldCanvas = this._renderingCanvas;
                const oldWidth = oldCanvas.width;
                const oldHeight = oldCanvas.height;
                const oldStyleWidth = oldCanvas.style.width;
                const oldStyleHeight = oldCanvas.style.height;

                // Destroy internal cache FIRST (while old context still exists)
                // This ensures textures are freed using the old context before it's destroyed
                this.destroyInternalCache();

                // Destroy old context manager
                if (this._glContext) {
                    this._glContext.destroy();
                    this._glContext = null;
                }

                // Drop the batch scratch buffers: they may still hold texture references belonging
                // to the destroyed context. _setupRenderer() below allocates fresh ones.
                this._batchTextures = null;

                // Note: destroyInternalCache() above already properly cleaned up all texture
                // and glContext references via internalCacheFree() callbacks

                // Create new rendering canvas element
                this._renderingCanvas = document.createElement('canvas');
                this._renderingCanvas.width = oldWidth;
                this._renderingCanvas.height = oldHeight;
                if (oldStyleWidth) {
                    this._renderingCanvas.style.width = oldStyleWidth;
                }
                if (oldStyleHeight) {
                    this._renderingCanvas.style.height = oldStyleHeight;
                }

                // Create new context manager with new canvas
                this._glContext = new WebglContextManager({
                    renderingCanvas: this._renderingCanvas,
                    unpackWithPremultipliedAlpha: this._unpackWithPremultipliedAlpha,
                    imageSmoothingEnabled: this._imageSmoothingEnabled,
                    initShaderProgram: this.constructor.initShaderProgram
                });

                // Verify context is valid
                if (!this._glContext.getContext()) {
                    $.console.error('Failed to recreate WebGL context: no GL context');
                    return null;
                }

                // Check if the new context has valid MAX_TEXTURE_IMAGE_UNITS
                try {
                    const maxTextures = this._glContext.getMaxTextures();
                    if (!maxTextures || maxTextures <= 0) {
                        $.console.error('Failed to recreate WebGL context: invalid MAX_TEXTURE_IMAGE_UNITS');
                        return null;
                    }
                } catch (e) {
                    $.console.error('Failed to verify new WebGL context:', e);
                    return null;
                }

                // Reinitialize renderer (shaders, framebuffers)
                this._setupRenderer();

                // Mark cache as needing refresh for future entries
                // (Old entries were already freed above)
                this.setInternalCacheNeedsRefresh();

                return this; // Return same drawer instance
            } catch (e) {
                $.console.error('Failed to recreate WebGL context:', e);
                return null;
            }
        }

        /**
         * Fall back to canvas drawer when WebGL fails (requires viewer.drawerCandidates to include 'canvas').
         * If allowed, switches the viewer to use the canvas drawer, raises the webgl-context-recovery-failed event
         * with the canvas drawer, and draws the current frame.
         * Otherwise, raise the event with canvasDrawer: null and rethrow the error.
         *
         * @param {Error} error - The error that triggered the fallback
         * @param {Array} tiledImages - Array of TiledImage objects to draw with the new drawer
         * @throws {Error} Re-throws the error if canvas is not an allowed fallback or if canvas drawer creation fails
         * @private
         */
        _fallbackToCanvasDrawer(error, tiledImages) {
            const oldWebGLDrawer = this;
            if (!this._canvasFallbackAllowed) {
                oldWebGLDrawer._raiseContextRecoveryFailedEvent(error, null);
                throw error;
            }
            const canvasDrawer = this.viewer.requestDrawer('canvas', {
                mainDrawer: true,
                redrawImmediately: false
            });

            if (canvasDrawer) {
                $.console.error('Failed to recreate WebGL context, switching to canvas drawer');
                oldWebGLDrawer._raiseContextRecoveryFailedEvent(error, canvasDrawer);
                this.viewer.world.requestInvalidate(true);
            } else {
                $.console.error('Failed to create canvas drawer as fallback');
                oldWebGLDrawer._raiseContextRecoveryFailedEvent(error, null);
                throw error;
            }
        }

        /**
         * Raise the webgl-context-recovery-failed event.
         * @param {Error} error - The error that triggered the recovery failure
         * @param {OpenSeadragon.CanvasDrawer} [canvasDrawer=null] - The canvas drawer that was created as a fallback, or null if canvas was not an allowed fallback or creation failed
         * @private
         */
        _raiseContextRecoveryFailedEvent(error, canvasDrawer = null) {
            if (!this.viewer) {
                return;
            }
            /**
             * Raised when the WebGL drawer fails to recover from a context loss. The drawer may fall back to
             * canvas drawer only when canvas is in the viewer's drawer list; otherwise canvasDrawer is null and no switch occurs.
             *
             * @event webgl-context-recovery-failed
             * @memberof OpenSeadragon.Viewer
             * @type {object}
             * @property {OpenSeadragon.Viewer} eventSource - A reference to the Viewer which raised the event.
             * @property {OpenSeadragon.WebGLDrawer} drawer - The WebGL drawer instance that failed to recover (may be destroyed).
             * @property {OpenSeadragon.CanvasDrawer} canvasDrawer - The canvas drawer that was created as a fallback, or null if canvas was not an allowed fallback or creation failed.
             * @property {Error} error - The original error that triggered the recovery attempt.
             * @property {?Object} userData - Arbitrary subscriber-defined object.
             */
            this.viewer.raiseEvent('webgl-context-recovery-failed', {
                drawer: this,
                canvasDrawer: canvasDrawer,
                error: error
            });
        }

        internalCacheCreate(cache, tile) {
            const tiledImage = tile.tiledImage;
            const gl = this._glContext ? this._glContext.getContext() : null;
            if (!gl) {
                $.console.error('WebGL context not available in internalCacheCreate');
                // Returning null means no usable record is stored, so the texture is retried once
                // a context exists again, instead of caching an empty record the tile can never
                // recover from. The cache parks a failed marker to throttle the retry to once per
                // second; context recovery calls setInternalCacheNeedsRefresh(), which outdates the
                // marker right away, so healing is not delayed by that cool-off.
                return null;
            }
            let texture;
            let position;

            let data = cache.data;
            let isCanvas = false;
            if (data instanceof CanvasRenderingContext2D || data instanceof OffscreenCanvasRenderingContext2D) {
                data = data.canvas;
                isCanvas = true;
            }

            if (!tiledImage.getIssue('webgl')) {
                if (isCanvas && $.isCanvasTainted(data)){
                    tiledImage.setIssue('webgl', 'WebGL cannot be used to draw this TiledImage because it has tainted data. Does crossOriginPolicy need to be set?');
                    this._raiseDrawerErrorEvent(tiledImage, this._canvasFallbackAllowed ?
                        'Tainted data cannot be used by the WebGLDrawer. Falling back to CanvasDrawer for this TiledImage.' :
                        'Tainted data cannot be used by the WebGLDrawer, and canvas fallback is not enabled.');
                    this.setInternalCacheNeedsRefresh();
                } else {
                    let sourceWidthFraction, sourceHeightFraction;
                    if (tile.sourceBounds) {
                        sourceWidthFraction = Math.min(tile.sourceBounds.width, data.width) / data.width;
                        sourceHeightFraction = Math.min(tile.sourceBounds.height, data.height) / data.height;
                    } else {
                        sourceWidthFraction = 1;
                        sourceHeightFraction = 1;
                    }

                    const overlap = tiledImage.source.tileOverlap;
                    const overlapFraction = this._calculateOverlapFraction(tile, tiledImage);
                    if( overlap > 0){
                        // calculate the normalized position of the rect to actually draw
                        // discarding overlap.
                        const left = (tile.x === 0 ? 0 : overlapFraction.x) * sourceWidthFraction;
                        const top = (tile.y === 0 ? 0 : overlapFraction.y) * sourceHeightFraction;
                        const right = (tile.isRightMost ? 1 : 1 - overlapFraction.x) * sourceWidthFraction;
                        const bottom = (tile.isBottomMost ? 1 : 1 - overlapFraction.y) * sourceHeightFraction;
                        position = this._glContext.makeQuadVertexBuffer(left, right, top, bottom);
                    } else if (sourceWidthFraction === 1 && sourceHeightFraction === 1) {
                        // no overlap and no padding: this texture can use the unit quad as its position data
                        position = this._glContext.getUnitQuad();
                    } else {
                        position = this._glContext.makeQuadVertexBuffer(0, sourceWidthFraction, 0, sourceHeightFraction);
                    }

                    // create a gl Texture for this tile using the manager
                    texture = this._glContext.createTexture(data, {
                        unpackWithPremultipliedAlpha: this._unpackWithPremultipliedAlpha
                    });

                    if (!texture) {
                        tiledImage.setIssue('webgl', 'Error creating texture in WebGL.');
                        const canvasAllowed = this._canvasFallbackAllowed;
                        this._raiseDrawerErrorEvent(tiledImage, canvasAllowed ?
                            'Unknown error when creating texture. Falling back to CanvasDrawer for this TiledImage.' :
                            'Cannot use WebGL for this TiledImage; canvas fallback is not enabled.');
                        this.setInternalCacheNeedsRefresh();
                    } else {
                        // TextureInfo stored in the cache
                        // Store reference to the context that created this texture
                        return {
                            texture: texture,
                            position: position,
                            overlapFraction: overlapFraction,
                            glContext: this._glContext  // Store context reference for safe deletion
                        };
                    }
                }
            }
            if (data instanceof Image ||
                (typeof ImageBitmap !== 'undefined' && data instanceof ImageBitmap)) {
                const canvas = document.createElement( 'canvas' );
                canvas.width = data.width;
                canvas.height = data.height;
                const context = canvas.getContext('2d', { willReadFrequently: true });
                context.drawImage( data, 0, 0 );
                data = context;
            }
            if (data instanceof CanvasRenderingContext2D || data instanceof OffscreenCanvasRenderingContext2D ) {
                return data;
            }
            $.console.error("Unsupported data used for WebGL Drawer - probably a bug!");
            return {};
        }

        internalCacheFree(data) {
            if (data && data.texture) {
                // Use the stored context reference if available, otherwise fall back to current context
                const glContext = data.glContext || this._glContext;

                if (glContext && !glContext.isDestroyed()) {
                    try {
                        glContext.deleteTexture(data.texture);
                    } catch (e) {
                        // Context may have been destroyed between check and deletion - safe to ignore
                    }
                }

                // Always nullify references
                data.texture = null;
                data.glContext = null;
            }
        }


        // private
        _calculateOverlapFraction(tile, tiledImage){
            const overlap = tiledImage.source.tileOverlap;
            const nativeWidth = tile.sourceBounds.width; // in pixels
            const nativeHeight = tile.sourceBounds.height; // in pixels
            const overlapWidth  = (tile.x === 0 ? 0 : overlap) + (tile.isRightMost ? 0 : overlap); // in pixels
            const overlapHeight = (tile.y === 0 ? 0 : overlap) + (tile.isBottomMost ? 0 : overlap); // in pixels
            const widthOverlapFraction = overlap / (nativeWidth + overlapWidth); // as a fraction of image including overlap
            const heightOverlapFraction = overlap / (nativeHeight + overlapHeight); // as a fraction of image including overlap
            return {
                x: widthOverlapFraction,
                y: heightOverlapFraction
            };
        }

        _setClip(){
            // no-op: called by _renderToClippingCanvas when tiledImage._clip is truthy
            // so that tests will pass.
        }

        // private
        _renderToClippingCanvas(item){

            this._clippingContext.clearRect(0, 0, this._clippingCanvas.width, this._clippingCanvas.height);
            this._clippingContext.save();
            if(this.viewer.viewport.getFlip()){
                const point = new $.Point(this.canvas.width / 2, this.canvas.height / 2);
                this._clippingContext.translate(point.x, 0);
                this._clippingContext.scale(-1, 1);
                this._clippingContext.translate(-point.x, 0);
            }

            if(item._clip){
                const polygon = [
                    {x: item._clip.x, y: item._clip.y},
                    {x: item._clip.x + item._clip.width, y: item._clip.y},
                    {x: item._clip.x + item._clip.width, y: item._clip.y + item._clip.height},
                    {x: item._clip.x, y: item._clip.y + item._clip.height},
                ];
                const clipPoints = polygon.map(coord => {
                    const point = item.imageToViewportCoordinates(coord.x, coord.y, true)
                        .rotate(this.viewer.viewport.getRotation(true), this.viewer.viewport.getCenter(true));
                    const clipPoint = this.viewportCoordToDrawerCoord(point);
                    return clipPoint;
                });
                this._clippingContext.beginPath();
                clipPoints.forEach( (coord, i) => {
                    this._clippingContext[i === 0 ? 'moveTo' : 'lineTo'](coord.x, coord.y);
                });
                this._clippingContext.clip();
                this._setClip();
            }
            if(item._croppingPolygons){
                const polygons = item._croppingPolygons.map(polygon => {
                    return polygon.map(coord => {
                        const point = item.imageToViewportCoordinates(coord.x, coord.y, true)
                            .rotate(this.viewer.viewport.getRotation(true), this.viewer.viewport.getCenter(true));
                        const clipPoint = this.viewportCoordToDrawerCoord(point);
                        return clipPoint;
                    });
                });
                this._clippingContext.beginPath();
                polygons.forEach((polygon) => {
                    polygon.forEach( (coord, i) => {
                        this._clippingContext[i === 0 ? 'moveTo' : 'lineTo'](coord.x, coord.y);
                    });
                });
                this._clippingContext.clip();
            }

            if(this.viewer.viewport.getFlip()){
                const point = new $.Point(this.canvas.width / 2, this.canvas.height / 2);
                this._clippingContext.translate(point.x, 0);
                this._clippingContext.scale(-1, 1);
                this._clippingContext.translate(-point.x, 0);
            }

            this._clippingContext.drawImage(this._renderingCanvas, 0, 0);

            this._clippingContext.restore();
        }

        /**
         * Set rotations for viewport & tiledImage
         * @private
         * @param {OpenSeadragon.TiledImage} tiledImage
         */
        _setRotations(tiledImage) {
            let saveContext = false;
            if (this.viewport.getRotation(true) % 360 !== 0) {
                this._offsetForRotation({
                    degrees: this.viewport.getRotation(true),
                    saveContext: saveContext
                });
                saveContext = false;
            }
            if (tiledImage.getRotation(true) % 360 !== 0) {
                this._offsetForRotation({
                    degrees: tiledImage.getRotation(true),
                    point: this.viewport.pixelFromPointNoRotate(
                        tiledImage._getRotationPoint(true), true),
                    saveContext: saveContext
                });
            }
        }

        // private
        _offsetForRotation(options) {
            const point = options.point ?
                options.point.times($.pixelDensityRatio) :
                this._getCanvasCenter();

            const context = this._outputContext;
            context.save();

            context.translate(point.x, point.y);
            context.rotate(Math.PI / 180 * options.degrees);
            context.translate(-point.x, -point.y);
        }

        // private
        _flip(options) {
            options = options || {};
            const point = options.point ?
            options.point.times($.pixelDensityRatio) :
            this._getCanvasCenter();
            const context = this._outputContext;

            context.translate(point.x, 0);
            context.scale(-1, 1);
            context.translate(-point.x, 0);
        }

        // private
        _drawDebugInfo( tilesToDraw, tiledImage, flipped ) {

            for ( let i = tilesToDraw.length - 1; i >= 0; i-- ) {
                const tile = tilesToDraw[ i ].tile;
                try {
                    this._drawDebugInfoOnTile(tile, tilesToDraw.length, i, tiledImage, flipped);
                } catch(e) {
                    $.console.error(e);
                }
            }
        }

        // private
        _drawDebugInfoOnTile(tile, count, i, tiledImage, flipped) {

            const colorIndex = this.viewer.world.getIndexOfItem(tiledImage) % this.debugGridColor.length;
            const context = this.context;
            context.save();
            context.lineWidth = 2 * $.pixelDensityRatio;
            context.font = 'small-caps bold ' + (13 * $.pixelDensityRatio) + 'px arial';
            context.strokeStyle = this.debugGridColor[colorIndex];
            context.fillStyle = this.debugGridColor[colorIndex];

            this._setRotations(tiledImage);

            if(flipped){
                this._flip({point: tile.position.plus(tile.size.divide(2))});
            }

            context.strokeRect(
                tile.position.x * $.pixelDensityRatio,
                tile.position.y * $.pixelDensityRatio,
                tile.size.x * $.pixelDensityRatio,
                tile.size.y * $.pixelDensityRatio
            );

            const tileCenterX = (tile.position.x + (tile.size.x / 2)) * $.pixelDensityRatio;
            const tileCenterY = (tile.position.y + (tile.size.y / 2)) * $.pixelDensityRatio;

            // Rotate the text the right way around.
            context.translate( tileCenterX, tileCenterY );
            const angleInDegrees = this.viewport.getRotation(true);
            context.rotate( Math.PI / 180 * -angleInDegrees );
            context.translate( -tileCenterX, -tileCenterY );

            if( tile.x === 0 && tile.y === 0 ){
                context.fillText(
                    "Zoom: " + this.viewport.getZoom(),
                    tile.position.x * $.pixelDensityRatio,
                    (tile.position.y - 30) * $.pixelDensityRatio
                );
                context.fillText(
                    "Pan: " + this.viewport.getBounds().toString(),
                    tile.position.x * $.pixelDensityRatio,
                    (tile.position.y - 20) * $.pixelDensityRatio
                );
            }
            context.fillText(
                "Level: " + tile.level,
                (tile.position.x + 10) * $.pixelDensityRatio,
                (tile.position.y + 20) * $.pixelDensityRatio
            );
            context.fillText(
                "Column: " + tile.x,
                (tile.position.x + 10) * $.pixelDensityRatio,
                (tile.position.y + 30) * $.pixelDensityRatio
            );
            context.fillText(
                "Row: " + tile.y,
                (tile.position.x + 10) * $.pixelDensityRatio,
                (tile.position.y + 40) * $.pixelDensityRatio
            );
            context.fillText(
                "Order: " + i + " of " + count,
                (tile.position.x + 10) * $.pixelDensityRatio,
                (tile.position.y + 50) * $.pixelDensityRatio
            );
            context.fillText(
                "Size: " + tile.size.toString(),
                (tile.position.x + 10) * $.pixelDensityRatio,
                (tile.position.y + 60) * $.pixelDensityRatio
            );
            context.fillText(
                "Position: " + tile.position.toString(),
                (tile.position.x + 10) * $.pixelDensityRatio,
                (tile.position.y + 70) * $.pixelDensityRatio
            );

            if (this.viewport.getRotation(true) % 360 !== 0 ) {
                this._restoreRotationChanges();
            }
            if (tiledImage.getRotation(true) % 360 !== 0) {
                this._restoreRotationChanges();
            }

            context.restore();
        }

        _drawPlaceholder(tiledImage){

            const bounds = tiledImage.getBounds(true);
            const rect = this.viewportToDrawerRectangle(tiledImage.getBounds(true));
            const context = this._outputContext;

            let fillStyle;
            if ( typeof tiledImage.placeholderFillStyle === "function" ) {
                fillStyle = tiledImage.placeholderFillStyle(tiledImage, context);
            }
            else {
                fillStyle = tiledImage.placeholderFillStyle;
            }

            this._offsetForRotation({degrees: this.viewer.viewport.getRotation(true)});
            context.fillStyle = fillStyle;
            context.translate(rect.x, rect.y);
            context.rotate(Math.PI / 180 * bounds.degrees);
            context.translate(-rect.x, -rect.y);
            context.fillRect(rect.x, rect.y, rect.width, rect.height);
            this._restoreRotationChanges();

        }

        /**
         * Get the canvas center
         * @private
         * @returns {OpenSeadragon.Point} The center point of the canvas
         */
        _getCanvasCenter() {
            return new $.Point(this.canvas.width / 2, this.canvas.height / 2);
        }

        // private
        _restoreRotationChanges() {
            const context = this._outputContext;
            context.restore();
        }

        // modified from https://developer.mozilla.org/en-US/docs/Web/API/WebGL_API/Tutorial/Adding_2D_content_to_a_WebGL_context
        static initShaderProgram(gl, vsSource, fsSource) {

            function loadShader(gl, type, source) {
                const shader = gl.createShader(type);

                // Send the source to the shader object

                gl.shaderSource(shader, source);

                // Compile the shader program

                gl.compileShader(shader);

                // See if it compiled successfully

                if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
                    const errorMsg = gl.getShaderInfoLog(shader);
                    const shaderType = type === gl.VERTEX_SHADER ? 'vertex' : 'fragment';
                    $.console.error(
                        `An error occurred compiling the ${shaderType} shader: ${errorMsg}`
                    );
                    gl.deleteShader(shader);
                    return null;
                }

                return shader;
            }

            const vertexShader = loadShader(gl, gl.VERTEX_SHADER, vsSource);
            if (!vertexShader) {
                throw new Error('Failed to compile vertex shader');
            }
            const fragmentShader = loadShader(gl, gl.FRAGMENT_SHADER, fsSource);
            if (!fragmentShader) {
                throw new Error('Failed to compile fragment shader');
            }

            // Create the shader program

            const shaderProgram = gl.createProgram();
            gl.attachShader(shaderProgram, vertexShader);
            gl.attachShader(shaderProgram, fragmentShader);
            gl.linkProgram(shaderProgram);

            // If creating the shader program failed, alert

            if (!gl.getProgramParameter(shaderProgram, gl.LINK_STATUS)) {
            $.console.error(
                `Unable to initialize the shader program: ${gl.getProgramInfoLog(
                shaderProgram
                )}`
            );
            return null;
            }

            return shaderProgram;
        }
    };


}( OpenSeadragon ));
