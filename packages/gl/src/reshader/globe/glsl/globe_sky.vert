#include <gl2_vert>
attribute vec2 aPosition;

// 球面相机的投影矩阵逆（仅用于还原视线方向，不含平移）
uniform mat4 uInvProjMatrix;
// 球面视图矩阵的旋转部分（去平移），把视线从相机空间转到单位球空间
uniform mat4 uGlobeRotViewMatrix;

varying vec3 vViewDir;

void main() {
    gl_Position = vec4(aPosition, 0.0, 1.0);
    // NDC → 相机空间视线方向，再经视图旋转转到单位球空间。
    // 【必须用 w=1 取「近平面上的点」，不能用 w=0】透视投影逆矩阵的第 3 列全为 0，
    // w=0 的"方向"变换会丢掉 z 分量（dir.z 恒为 0，中心像素甚至 NaN），视线方向退化成
    // 屏幕平面上的径向向量：cubemap 天空盒按它采样就变成从屏幕中心向外的放射状条纹，
    // 星空也跟着变成放射线。相机在相机空间原点，近平面点 (x, y, -near) 的坐标本身就是
    // 视线方向（z<0 朝前），无需再除以 near（片元里统一 normalize）。
    vec4 camDir = uInvProjMatrix * vec4(aPosition, -1.0, 1.0);
    vec3 dir = mat3(uGlobeRotViewMatrix) * camDir.xyz;
    vViewDir = dir;
}
